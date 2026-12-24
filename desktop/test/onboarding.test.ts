import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AppUpdate, AppUpdateReceipt } from "../src/app-update";
import type { UpdateStatus } from "../src/updates";
import { COTAL_CLOUD_IDP, refusalView, type Frame, type Request } from "../src/model.ts";
import { MAX_MANAGER_MAX_AGENTS as MAX_HELD_AGENTS } from "../../packages/workspace/src/manager-seat-limit.ts";

const { JSDOM } = createRequire(import.meta.url)("jsdom");
test("Desktop explains why it cannot adopt the terminal command yet", async () => {
  const commandLine = process.env.COTAL_COMMAND_LINE_FIXTURE
    ? JSON.parse(readFileSync(process.env.COTAL_COMMAND_LINE_FIXTURE, "utf8")).result
    : { launchers: [{ state: "service-runs-from-copy", launcher: "/home/person/.local/bin/cotal" }] };
  let adoptionRequests = 0;
  const a = await app({ installed: true, connected: true, platform: "linux", recovery: true,
    serviceControl: request => request.op === "command-line" ? (++adoptionRequests === 1 ? commandLine : { launchers: [] }) : undefined });
  try {
    await a.finishOwnership();
    await a.click("view-settings");
    assert.equal(a.node("settings-repair-copy").textContent, "Another Cotal installation on this computer runs the background service. Repair shows what stops before it moves the service and the cotal command to this app.");
    await a.click("settings-repair");
    assert.ok(a.calls.some(request => request.op === "repair-plan"));
    await a.click("repair-apply");
    assert.equal(adoptionRequests, 2);
    assert.doesNotMatch(a.node("settings-repair-copy").textContent ?? "", /Another Cotal installation/);
  } finally { a.dom.window.close(); }
});

test("Settings confirms a live disconnect whose refreshed status is not-requested", async () => {
  const { space, disconnected, status } = process.env.SETTINGS_DISCONNECT_FIXTURE ? JSON.parse(readFileSync(process.env.SETTINGS_DISCONNECT_FIXTURE, "utf8")) : {
    space: "team", disconnected: { state: "disconnected" }, status: { state: "not-requested" },
  };
  const account = { mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] };
  const a = await app({ installed: true, account,
    serviceControl: request => {
      if (request.op === "service-disconnect") { account.spaces = []; return disconnected; }
      if (request.op === "service-status") return status;
    },
  });
  try {
    await a.click("view-settings");
    await a.click("settings-disconnect");
    const copy = a.node("account-confirm-copy").textContent ?? "";
    await a.click("account-confirm");
    assert.ok(a.calls.some(request => request.op === "service-disconnect"), space);
    assert.match(a.node("account-outcome").textContent ?? "", /: disconnected\./);
    assert.doesNotMatch(a.node("account-outcome").textContent ?? "", /incomplete/);
    assert.equal(copy, "Disconnect these spaces from this computer, one at a time. You can connect them again later; the space owner will be asked to approve this computer again. This computer stays in your dashboard.");
  } finally { a.dom.window.close(); }
});

test("Settings reviews both spaces in one question and sends only the ids shown for each", async () => {
  const account = { idpUrl: COTAL_CLOUD_IDP, mode: "account", hostSupport: "supported", spaces: ["team", "other"].map(space => ({ space, desired: true, observed: "connected" })) };
  const custody = "a".repeat(64);
  let release!: () => void;
  const reading = new Promise<void>(resolve => { release = resolve; });
  const a = await app({ installed: true, count: 2, account,
    serviceControl: async request => {
      if (request.op === "service-disconnect-review") await reading;
      if (request.op === "service-disconnect-review") return { kind: "service-disconnect-review", space: request.space,
        ...(request.space === "team" ? { agents: [{ id: "uid_writer", name: "Writer", application: "codex" }], custody } : { agents: null }) };
      if (request.op === "service-disconnect") { account.spaces = account.spaces.filter(row => row.space !== request.space); return { state: "disconnected" }; }
    } });
  try {
    await a.click("view-settings"); await a.click("settings-disconnect");
    const pending = () => [...a.doc.querySelectorAll('[role="status"][data-action-progress]')];
    assert.deepEqual(pending().map(node => [node.textContent, node.hasAttribute("data-progress-spinner")]), [["Checking which agents are running…", true]]);
    assert.equal(a.node("account-confirm-spaces").children.length, 2, "the spaces are named while their agents are read");
    assert.equal(a.node<HTMLButtonElement>("account-confirm").disabled, true);
    await a.click("account-confirm");
    assert.equal(a.calls.filter(r => r.op === "service-disconnect").length, 0);
    release(); await settle();
    assert.equal(pending().length, 0);
    assert.equal(a.node<HTMLButtonElement>("account-confirm").disabled, false);
    const text = a.node("account-confirm-spaces").textContent ?? "";
    assert.match(text, /My team.*This stops 1 running agent \(Writer/);
    assert.match(text, /Other team.*Cotal couldn't check which agents are running/);
    assert.deepEqual(a.calls.filter(r => r.op === "service-disconnect-review").map(r => r.space), ["team", "other"]);
    assert.equal(a.calls.filter(r => r.op === "service-disconnect").length, 0);
    await a.click("account-confirm");
    assert.deepEqual(structuredClone(a.calls.filter(r => r.op === "service-disconnect")), [
      { op: "service-disconnect", space: "team", provider: COTAL_CLOUD_IDP, reviewed: { agents: ["uid_writer"], custody } },
      { op: "service-disconnect", space: "other", provider: COTAL_CLOUD_IDP, reviewed: { agents: null } },
    ]);
  } finally { a.dom.window.close(); }
});

test("Settings stops its disconnect sequence on a changed space and waits for another press", async () => {
  const account = { idpUrl: COTAL_CLOUD_IDP, mode: "account", hostSupport: "supported", spaces: ["team", "other"].map(space => ({ space, desired: true, observed: "connected" })) };
  const review = { kind: "service-disconnect-review", space: "team", agents: [{ id: "uid_writer", name: "Writer", application: "codex" }] };
  let changed = false;
  const a = await app({ installed: true, count: 2, account,
    serviceControl: request => {
      if (request.op === "service-disconnect-review") return { kind: "service-disconnect-review", space: request.space, agents: [] };
      if (request.op !== "service-disconnect") return;
      if (!changed) { changed = true; return { error: { code: "REVIEW_REQUIRED", review } }; }
      account.spaces = account.spaces.filter(row => row.space !== request.space);
      return { state: "disconnected" };
    } });
  try {
    await a.click("view-settings"); await a.click("settings-disconnect"); await a.click("account-confirm");
    assert.deepEqual(a.calls.filter(r => r.op === "service-disconnect").map(r => r.space), ["team"]);
    assert.match(a.node("account-confirm-copy").textContent ?? "", /^The running agents changed\. Check the list again\./);
    assert.match(a.node("account-confirm-spaces").textContent ?? "", /This stops 1 running agent \(Writer/);
    assert.equal(a.doc.activeElement, a.node("account-confirm-title"));
    await a.click("account-confirm");
    assert.deepEqual(structuredClone(a.calls.filter(r => r.op === "service-disconnect")), [
      { op: "service-disconnect", space: "team", provider: COTAL_CLOUD_IDP, reviewed: { agents: [] } },
      { op: "service-disconnect", space: "team", provider: COTAL_CLOUD_IDP, reviewed: { agents: ["uid_writer"] } },
      { op: "service-disconnect", space: "other", provider: COTAL_CLOUD_IDP, reviewed: { agents: [] } },
    ]);
  } finally { a.dom.window.close(); }
});

for (const legacy of [true, false]) test(`Settings Disconnect scopes a ${legacy ? "legacy" : "current"} account frame by the provider of each space`, async () => {
  const providerB = "https://second.example/api/auth";
  const rows = ["team", "other", "unknown"].map((space, index) => ({ space, desired: false, observed: "connected",
    ...(legacy ? {} : { provider: [COTAL_CLOUD_IDP, providerB, null][index] }) }));
  const accountA = { idpUrl: COTAL_CLOUD_IDP, mode: "account", hostSupport: "supported", spaces: legacy ? rows.slice(0, 2) : rows };
  const accountB = { idpUrl: providerB, mode: "per-space", hostSupport: "unsupported", spaces: accountA.spaces };
  const managers = rows.map(({ space }) => ({ space, state: "answering", instanceId: space, connectors: [{ state: "available" }] }));
  const a = await app({ installed: true, homeStatus: { state: "ready", version: "test", managers, account: { ...accountA, spaces: rows, accounts: [accountA, accountB] } },
    serviceControl: request => {
      if (request.op === "spaces") return { signedInProviders: [COTAL_CLOUD_IDP, providerB], spaces: [
        { space: "team", idp: COTAL_CLOUD_IDP, mode: "user" }, { space: "other", idp: legacy ? providerB : COTAL_CLOUD_IDP, mode: "user" },
        { space: "unknown", ...(legacy ? {} : { idp: COTAL_CLOUD_IDP }), mode: "user" },
      ] };
      if (request.op === "service-disconnect-review") return { kind: "service-disconnect-review", space: request.space, agents: [] };
    } });
  try {
    const shown = [...a.doc.querySelectorAll("#connected-spaces [data-space]")].map(row => row.getAttribute("data-space"));
    assert.ok(shown.includes("other"), `Home keeps the other provider's space: ${shown.join(", ")}`);
    if (!legacy) assert.ok(shown.includes("unknown"), `Home keeps the explicitly unknown space: ${shown.join(", ")}`);
    await a.click("view-settings");
    await a.click("settings-disconnect");
    const listed = () => [...a.node("account-confirm-spaces").children].map(row => row.textContent?.split(":")[0]);
    assert.deepEqual(listed(), ["team"], "A's question includes its own undesired space and excludes B and unknown");
    await a.click("account-confirm");
    assert.deepEqual(a.calls.filter(request => request.op === "service-disconnect").map(request => [request.space, request.provider]), [["team", COTAL_CLOUD_IDP]]);
    const picker = a.node<HTMLSelectElement>("settings-account-picker");
    picker.value = providerB;
    picker.dispatchEvent(new a.dom.window.Event("change"));
    await a.click("settings-disconnect");
    assert.deepEqual(listed(), ["other"], "B's own question still offers its manually connected space");
  } finally { a.dom.window.close(); }
});

test("Settings Disconnect offers a legacy account row with no provider field or older map entry", async () => {
  const provider = "https://cloud.cotal.ai/api/auth";
  const account = { idpUrl: provider, mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] };
  const a = await app({ installed: true, connected: true, account, serviceControl: request => {
    if (request.op === "spaces") return { signedInProviders: [], spaces: [] };
    if (request.op === "service-disconnect-review") return { kind: "service-disconnect-review", space: request.space, agents: [] };
  } });
  try {
    await a.click("view-settings");
    assert.equal(a.node<HTMLButtonElement>("settings-disconnect").disabled, false);
    await a.click("settings-disconnect");
    assert.deepEqual(a.calls.filter(request => request.op === "service-disconnect-review").map(request => request.space), ["team"]);
  } finally { a.dom.window.close(); }
});

for (const mixed of [false, true]) test(`Settings Disconnect never offers a shared undesired legacy row with no provider evidence (${mixed ? "one account row, two signed-in providers" : "two account rows"})`, async () => {
  const providerB = "https://second.example/api/auth";
  const spaces = [{ space: "team", desired: false, observed: "connected" }];
  const accountA = { idpUrl: COTAL_CLOUD_IDP, mode: "account", hostSupport: "supported", spaces };
  const accountB = { ...accountA, idpUrl: providerB };
  const managers = [{ space: "team", state: "answering", instanceId: "team", connectors: [{ state: "available" }] }];
  const a = await app({ installed: true, homeStatus: { state: "ready", version: "test", managers, account: { ...accountA, accounts: mixed ? [accountA] : [accountA, accountB] } },
    serviceControl: request => request.op === "spaces" ? { signedInProviders: [COTAL_CLOUD_IDP, providerB], spaces: [] } : undefined });
  try {
    await a.click("view-settings");
    const disabledA = a.node<HTMLButtonElement>("settings-disconnect").disabled;
    const picker = a.node<HTMLSelectElement>("settings-account-picker");
    assert.ok([...picker.options].some(option => option.value === providerB));
    picker.value = providerB; picker.dispatchEvent(new a.dom.window.Event("change"));
    const disabledB = a.node<HTMLButtonElement>("settings-disconnect").disabled;
    assert.deepEqual([disabledA, disabledB], [true, true]);
  } finally { a.dom.window.close(); }
});

test("Settings Disconnect reports a changed account and does not continue the reviewed list", async () => {
  const account = { idpUrl: COTAL_CLOUD_IDP, mode: "account", hostSupport: "supported", spaces: ["team", "other"].map(space =>
    ({ space, provider: COTAL_CLOUD_IDP, desired: true, observed: "connected" })) };
  const message = "This space is no longer confirmed for the selected account. Nothing was stopped or removed. Check your spaces again.";
  const a = await app({ installed: true, count: 2, account, serviceControl: request => {
    if (request.op === "service-disconnect-review") return { kind: "service-disconnect-review", space: request.space, agents: [] };
    if (request.op === "service-disconnect") return { error: { code: "DISCONNECT_ACCOUNT_CHANGED", message } };
  } });
  try {
    await a.click("view-settings"); await a.click("settings-disconnect"); await a.click("account-confirm");
    assert.deepEqual(a.calls.filter(request => request.op === "service-disconnect").map(request => [request.space, request.provider]), [["team", COTAL_CLOUD_IDP]]);
    assert.ok(a.node("account-outcome").textContent?.includes(message));
  } finally { a.dom.window.close(); }
});
// The Manager reason 0.184.1 records, word for word, on a computer with no npm.
const SEED_REASON = "hosted connector reconciliation failed: replacement connector reconciliation failed (exit 1): × a previous connector seed failed (package \"claude\", phase add): failed to seed connector \"claude\" from /home/person/.config/cotal/seed/store/0.177.0/claude: @cotal-ai/connector-claude-code npm install failed: npm is not on PATH - fix that, then run `cotal ext seed --repair`; run `cotal ext seed --repair` with the installed CLI";
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const bundle = build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } }).then(output => {
  assert.ok(!Array.isArray(output) && "output" in output);
  const entry = output.output.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry && "code" in entry); return entry.code;
});
async function app(options: { commandLineUnavailable?: boolean; takeCommandLineNote?: () => boolean; homeStatus?: Record<string, unknown>; serviceControl?: (request: Request) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>; relocated?: string; moveFails?: string; openFails?: string; installCode?: string; logoutError?: Frame["error"] | ((r: Request & Record<string, unknown>) => Frame["error"] | undefined); repairPlan?: Record<string, unknown>; repairApply?: Record<string, unknown>; removedAccount?: boolean; managerRefused?: boolean; seedFailed?: boolean; seedRepairFails?: boolean; managerStarting?: { reason: string; startedAgoMs: number }; recovery?: boolean; browserFailureAt?: number; copyFailure?: boolean; appReceipt?: AppUpdateReceipt; serviceRecord?: { target: string; outcome: string; code: number } | null; platform?: string; appVersion?: string; update?: UpdateStatus; nativeCheckError?: boolean; nativeCheckPending?: boolean; policyError?: boolean; policyPending?: boolean; policyHold?: boolean; appUpdate?: AppUpdate; autoUpdates?: boolean | "unknown"; registryLatest?: string; personal?: boolean; label?: string; kind?: string; account?: Record<string, unknown>; provider?: string; link?: string; installed?: boolean; installNotAnswering?: string | boolean; connected?: boolean; count?: number; serviceState?: string; loginReason?: string; setupCode?: string; statusError?: boolean | string; statusErrorDetail?: () => Record<string, unknown> | undefined; statusOnlyError?: string; interrupted?: boolean; interruptedAbout?: boolean; runningAbout?: boolean; setup?: { phase: "running" | "ready" | "ended"; mutex: "held" | "released" | "unknown" }; loadedReceipt?: AppUpdateReceipt; agentsRead?: boolean; unreadableResult?: boolean; deliveryFailures?: { count: number; when: "before-take" | "after-take" }; storageFrom?: { local: Record<string, string>; session: Record<string, string> }; retainedOutcome?: { result: unknown; taken?: "startup" | "late"; attempt?: string }; sessionStorageThrows?: boolean; holdResultRead?: boolean; legacyStartup?: boolean; applyRefusedReason?: string; setupEndsAtFirstRead?: Record<string, unknown>; finishedStoppedUpdate?: string; mismatch?: boolean; loading?: boolean; otherProviderFailed?: boolean; ownProviderFailed?: boolean; oldDaemon?: boolean; switched?: boolean; credentialsKept?: { space: string; path: string; reason: string }[] } = {}, managerRows?: Record<string, unknown>[]) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window, doc = win.document as Document;
  const calls: Request[] = [], urls: string[] = [], nativeCalls: string[] = [], checkArgs: { manual?: boolean }[] = [], applyArgs: { explicit?: boolean }[] = [], moveArgs: Record<string, unknown>[] = [];
  const realTimeout = setTimeout;
  let update = options.update;
  let autoUpdates = options.autoUpdates ?? true;
  const callbacks = new Map<number, (frame: unknown) => void>(); let next = 0;
  const listeners = new Map<string, number>();
  const fire = (event: string, payload: unknown) => {
    const handler = listeners.get(event);
    assert.ok(handler, `listening for ${event}`);
    callbacks.get(handler)!({ event, payload });
  };
  let applyFailure: (AppUpdate & { reasonCode?: "status-timeout" }) | undefined;
  const failApply = (failure: NonNullable<typeof applyFailure>) => { applyFailure = failure; };
  const returnApply = (view: NonNullable<typeof applyFailure>) => { applyFailure = undefined; options.appUpdate = view; };
  let applyWait: Promise<void> | undefined;
  const holdApply = () => {
    let release!: () => void;
    applyWait = new Promise(resolve => { release = resolve; });
    return () => { applyWait = undefined; release(); };
  };
  let installed = options.installed ?? false, stopped = false, stoppedByYou = false;
  // setup: the native side of a Windows setup the window may open during. While the handover phase is
  // "running" every bridge request is refused as setup running; from "ready" the bridge answers. While the
  // setup mutex is held, or cannot be told apart from held, the update result is deferred, which is not the
  // same as no result; once the mutex is gone it is taken once, atomically, and never again.
  // The native contract the window is held to. A record taken at process open, because no setup mutex existed then,
  // is delivered as today: the bare result, once. Any other take is late: while the mutex is held the answer is
  // { deferred: "held" }, while its check cannot answer { deferred: "unknown" } (never completion), and once it is
  // absent the record is taken once and the outcome { attempt, taken: "late", result } is kept and redelivered,
  // unchanged, to every ask in the same app process (a reload of the window included) until a new install starts.
  // A setup that holds the mutex again drops it; that setup's end is a new attempt.
  // taken: takes of a record from disk; delivered: answers that reached the window; after: asks after one reached it;
  // failed: asks that rejected.
  const startupTake = options.setup?.mutex === "released" && !options.setupEndsAtFirstRead && !options.retainedOutcome;
  let attempts = options.retainedOutcome ? 1 : 0;
  // The native side's own kept outcome, with its own attempt name: a reload asks the same app process.
  let retained: { attempt: string; taken: "startup" | "late"; result: unknown } | undefined = options.retainedOutcome
    ? { attempt: options.retainedOutcome.attempt ?? "attempt-1", taken: options.retainedOutcome.taken ?? "late", result: options.retainedOutcome.result } : undefined;
  let failuresLeft = options.deliveryFailures?.count ?? 0, startupSuperseded = false;
  const receiptReads = { deferred: 0, held: 0, unknown: 0, taken: options.retainedOutcome ? 1 : 0, delivered: 0, after: 0, failed: 0, loaded: 0, serviceRecord: 0 };
  let releaseLogin: (() => void) | undefined, releaseSetup: (() => void) | undefined, releaseResultRead: (() => void) | undefined;
  let releaseOwnership: (() => void) | undefined;
  let holdManualCheck = false;
  let releaseManualCheck: (() => void) | undefined;
  let holdAutomaticCheck = false;
  let releaseAutomaticCheck: (() => void) | undefined;
  let releasePolicy: (() => void) | undefined;
  let closeWatch: ((frame: Frame) => void) | undefined;
  let pushWatchStatus: (() => void) | undefined;
  const manager = { space: "team", state: "answering", instanceId: "instance", connectors: [{ state: "available" }] };
  const managers = new Map(options.connected ? [[manager.space, manager]] : []);
  let tick: (() => Promise<void>) | undefined;
  let clock: (() => void) | undefined;
  let now = Date.now();
  win.Date.now = () => now;
  // The setup cells keep the poll captured but let the window's short waits (250 ms and the like) run, so a wait
  // loop in an action does not take the poll's place and never return.
  // The setup cells run short waits (250 ms and the like) at once, and keep every longer timer by id with its due
  // time, cancellable, so a quiet tick runs whatever is due, the poll among them, as a clock would. Other cells keep
  // the single captured poll they were written against.
  const timers = new Map<number, { fn: () => unknown; due: number; delay: number }>();
  let nextTimer = 10;
  win.setTimeout = (fn: () => Promise<void>, delay?: number) => {
    if (options.setup && (delay ?? 0) < 1000) { realTimeout(() => void fn(), 0); return 3; }
    if (!options.setup) { tick = fn; return 1; }
    const id = ++nextTimer;
    timers.set(id, { fn, due: now + (delay ?? 0), delay: delay ?? 0 });
    return id;
  };
  win.clearTimeout = (id?: number) => { if (options.setup && id !== undefined) timers.delete(id); };
  // Runs every timer due by the clock, in due order; a timer armed while they run waits for its own time.
  const runDue = async () => {
    const due = [...timers.entries()].filter(([, timer]) => timer.due <= now).sort((x, y) => x[1].due - y[1].due);
    for (const [id, timer] of due) { if (!timers.has(id)) continue; timers.delete(id); await timer.fn(); }
  };
  win.setInterval = (fn: () => void) => { clock = fn; return 2; }; win.clearInterval = () => { clock = undefined; };
  let copied = "";
  Object.defineProperty(win.navigator, "clipboard", { value: { writeText: async (value: string) => { if (options.copyFailure) throw new Error("Clipboard unavailable"); copied = value; } } });
  win.HTMLImageElement.prototype.decode = async () => {};
  win.isTauri = true;
  win.__TAURI_INTERNALS__ = {
    transformCallback(fn: (frame: unknown) => void) { callbacks.set(++next, fn); return next; }, unregisterCallback() {},
    async invoke(cmd: string, args: { explicit?: boolean; manual?: boolean; request?: Request; url?: string; onEvent?: { id: number }; event?: string; handler?: number } = {}) {
      if (cmd === "plugin:deep-link|get_current") return options.link ? [options.link] : null;
      if (cmd === "plugin:event|listen") { listeners.set(args.event!, args.handler!); return ++next; }
      if (cmd === "desktop_presence") return { loginEnabled: false, relocationOffer: false, pinOffer: false, pinMessage: "" };
      // The one-shot record setup's move writes; absent for the launch offer's move or a hand-typed --relocated.
      if (cmd === "take_relocated_setup") return options.relocated ?? null;
      if (cmd === "first_paint") return;
      if (cmd === "prepare_command_line") return options.commandLineUnavailable ? "tcsh" : null;
      if (cmd === "take_command_line_note") return options.takeCommandLineNote?.() ?? false;
      if (cmd === "set_connection_state") return;
      if (cmd === "app_platform" && options.platform) return options.platform;
      if (cmd === "app_version") {
        if (options.interruptedAbout && !options.appVersion) throw new Error("Native app version unavailable");
        return options.appVersion ?? "test";
      }
      nativeCalls.push(cmd);
      if (cmd === "app_update_check") {
        checkArgs.push({ manual: args.manual });
        if (options.nativeCheckError) throw new Error("Native check unavailable");
        if (options.nativeCheckPending) await new Promise(() => {});
        if (args.manual && holdManualCheck) await new Promise<void>(resolve => { releaseManualCheck = resolve; });
        if (!args.manual && holdAutomaticCheck) await new Promise<void>(resolve => { releaseAutomaticCheck = resolve; });
        return options.appUpdate ?? { phase: "unconfigured" };
      }
      if (cmd === "app_update_receipt") {
        if (!options.setup) return options.appReceipt;
        // A cell can hold one read open, to see what the window shows while it waits for the answer.
        if (options.holdResultRead) { options.holdResultRead = false; await new Promise<void>(resolve => { releaseResultRead = resolve; }); }
        // An older result the app took at start-up, before it saw this setup's mutex.
        if (options.loadedReceipt) {
          const loaded = options.loadedReceipt; options.loadedReceipt = undefined; receiptReads.loaded++;
          return options.legacyStartup ? loaded : { attempt: "attempt-0", taken: "startup", result: loaded };
        }
        // Setup ends between the refused about and the window's first request for the result.
        if (options.setupEndsAtFirstRead) { const after = options.setupEndsAtFirstRead; options.setupEndsAtFirstRead = undefined; moveSetup({ phase: "ended", mutex: "released" }, after as Partial<typeof options>); }
        // A record taken at process open: today's app hands it over bare (legacyStartup, the controls of today's
        // reader); under the agreed contract it is { attempt, taken: "startup", result }, retained like a late one.
        if (startupTake && options.setup.mutex === "released" && !startupSuperseded) {
          if (options.legacyStartup) {
            if (receiptReads.taken > 0) { receiptReads.after++; return null; }
            receiptReads.taken++; receiptReads.delivered++;
            return options.appReceipt ?? null;
          }
          if (retained === undefined) { receiptReads.taken++; attempts++; retained = { attempt: `attempt-${attempts}`, taken: "startup", result: options.appReceipt ?? null }; }
          if (receiptReads.delivered > 0) receiptReads.after++;
          receiptReads.delivered++;
          return retained;
        }
        if (options.setup.mutex !== "released") {
          receiptReads.deferred++; receiptReads[options.setup.mutex]++;
          // A setup that holds the mutex again drops what was kept, a start-up result included; its end is a new, late attempt.
          if (options.setup.mutex === "held" && retained !== undefined) { retained = undefined; receiptReads.delivered = 0; }
          if (options.setup.mutex === "held") startupSuperseded = true;
          return { deferred: options.setup.mutex };
        }
        if (receiptReads.delivered > 0) receiptReads.after++;
        if (failuresLeft > 0 && options.deliveryFailures?.when === "before-take" && retained === undefined) {
          failuresLeft--; receiptReads.failed++; throw new Error("The window could not reach the app.");
        }
        if (retained === undefined) {
          receiptReads.taken++; attempts++;
          retained = { attempt: `attempt-${attempts}`, taken: "late", result: options.unreadableResult ? { unreadable: true } : options.appReceipt ?? null };
        }
        if (failuresLeft > 0) { failuresLeft--; receiptReads.failed++; throw new Error("The window could not reach the app."); }
        receiptReads.delivered++;
        return retained;
      }
      if (cmd === "app_update_service_record") { receiptReads.serviceRecord++; return options.serviceRecord ?? null; }
      if (cmd === "app_update_apply") {
        applyArgs.push({ explicit: args.explicit });
        // In the setup cells an apply that is accepted starts installing, as the native updater reports it.
        if (options.setup && options.applyRefusedReason && options.appUpdate?.version) return { phase: "available", version: options.appUpdate.version, reason: options.applyRefusedReason };
        if (options.setup && options.appUpdate?.version) options.appUpdate = { phase: "installing", version: options.appUpdate.version };
        if (applyWait) await applyWait;
        if (applyFailure) {
          fire("desktop-update", applyFailure);
          throw applyFailure.reason;
        }
        return options.appUpdate ?? { phase: "unconfigured" };
      }
      if (cmd === "move_to_applications") { moveArgs.push(args as Record<string, unknown>); if (options.moveFails) throw options.moveFails; return; }
      if (cmd === "open_installed_app") { if (options.openFails) throw options.openFails; return; }
      if (cmd === "app_update_download") return options.appUpdate = { phase: "ready", version: options.appUpdate?.version };
      if (cmd === "open_browser") {
        urls.push(args.url!);
        if (urls.length === options.browserFailureAt) throw "The browser could not be opened.";
        return;
      }
      assert.equal(cmd, "daemon_request"); const r = args.request! as Request & { ownership?: boolean }; calls.push(r);
      if (options.setup?.phase === "running") return { v: 1, event: "result", ok: false, error: { code: "SETUP_RUNNING", message: "Cotal is being updated. This window updates when it finishes." } } satisfies Frame;
      // After a setup that stopped partway the app refuses every bridge request, the update preference included
      // (app.rs run_held), until the update is finished.
      if (options.setup && options.interrupted) return { v: 1, event: "result", ok: false, error: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." } } satisfies Frame;
      const ok = (result: Record<string, unknown>): Frame => ({ v: 1, event: "result", ok: true, result });
      const statusErrorDetail = () => { const detail = options.statusErrorDetail?.(); return detail ? { detail } : {}; };
      const held = options.serviceControl?.(r);
      const serviceControl = held instanceof Promise ? await held : held;
      if (["agent-stop", "agent-terminal", "logout-review", "logout-repair", "service-disconnect-review", "service-disconnect"].includes(r.op) && serviceControl?.error) {
        return { v: 1, event: "result", ok: false, error: serviceControl.error as Frame["error"] } satisfies Frame;
      }
      if (r.op === "update-policy" && serviceControl?.error) return { v: 1, event: "result", ok: false, error: serviceControl.error as Frame["error"] } satisfies Frame;
      if (serviceControl) return ok(serviceControl);
      const send = (frame: Frame, index: number) => callbacks.get(args.onEvent!.id)!({ message: frame, index });
      if (r.op === "update-policy") { if (options.policyPending) await new Promise(() => {}); if (options.policyHold) await new Promise<void>(resolve => { releasePolicy = resolve; }); if (options.policyError) throw new Error("Preference unavailable"); if (r.auto !== undefined) autoUpdates = r.auto; if (r.notify !== undefined) update = { ...update!, notify: r.notify }; return ok({ auto: autoUpdates, notify: update?.notify !== false }); }
      if (r.op === "update-settings") { update = { ...update!, ...(r.notify !== undefined ? { notify: r.notify } : {}), ...(r.auto !== undefined ? { automatic: r.auto } : {}) }; return ok({ update }); }
      if (r.op === "update-latest") return ok({ version: update?.latest ?? options.appVersion ?? "0.0.0", checkedAt: now });
      if (r.op === "update-release") return ok({ assets: [] });
      if (r.op === "command-line") return ok({ launchers: [] });
      if (r.op === "about") {
        if (r.ownership) {
          if (options.recovery && !releaseOwnership) await new Promise<void>(resolve => { releaseOwnership = resolve; });
          return ok({ ownership: options.recovery ? { state: "another-installation", owner: { kind: "cli" } } : { state: "same-installation" } });
        }
        if (options.interruptedAbout) return { v: 1, event: "result", ok: false, error: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." } };
        if (options.runningAbout) return { v: 1, event: "result", ok: false, error: { code: "SETUP_RUNNING", message: "Cotal is being updated. This window updates when it finishes." } };
        if (options.loading) await new Promise(() => {});
        return ok({ version: options.appVersion ?? "test", machine: "My computer", platform: options.platform ?? "darwin", arch: "arm64", memoryBytes: 36 * 1024 ** 3 });
      }
      if (r.op === "start") {
        if (options.serviceState === "task-registration-refused") return { v: 1, event: "result", ok: false, error: { code: "TARGET_UNAVAILABLE", native: { code: "TASK_REGISTRATION_REFUSED" } } } satisfies Frame;
        if (options.serviceState === "missing-unit-source") return { v: 1, event: "result", ok: false, error: { code: "TARGET_NOT_FOUND" } } satisfies Frame;
        if (options.installNotAnswering) {
          const reason = typeof options.installNotAnswering === "string" ? ` It refused to start: ${options.installNotAnswering}` : "";
          return { v: 1, event: "result", ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: `Cotal asked the background service on this computer to start, and it did not answer within 15 seconds.${reason}`, remedy: "choose Repair.", native: { code: "NOT_ANSWERING" } } } satisfies Frame;
        }
        stopped = false; return ok({ state: "start-requested", unit: "test-service" });
      }
      if (r.op === "install") {
        if (options.serviceState === "missing-receipt") return { v: 1, event: "result", ok: false, error: { code: "TARGET_NOT_FOUND", message: "this daemon has no installed unit recorded by `cotal daemon install`; nothing was removed" } } satisfies Frame;
        if (options.installCode) return { v: 1, event: "result", ok: false, error: { code: "CONFLICT", message: "this copy is on a disk image or in an App Translocation folder, so its background service was not registered", native: { code: options.installCode } } } satisfies Frame;
        installed = true;
        if (options.installNotAnswering) {
          stopped = true;
          const reason = typeof options.installNotAnswering === "string" ? ` It refused to start: ${options.installNotAnswering}` : "";
          return { v: 1, event: "result", ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: `Cotal asked the background service on this computer to start, and it did not answer within 15 seconds.${reason}`, remedy: "choose Repair.", native: { code: "NOT_ANSWERING" } } } satisfies Frame;
        }
        stopped = false;
        return ok({ installed: true });
      }
      if (r.op === "repair-plan" && options.repairPlan) return ok(options.repairPlan);
      if (r.op === "repair-apply" && options.repairApply) return ok(options.repairApply);
      // A space stopped because its connectors could not be set up (what 0.184.1 records with no npm).
      if (r.op === "repair-plan" && options.seedFailed) return ok({ digest: "c".repeat(64), steps: [
        { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." },
        { step: "connectors", outcome: "fix", found: "Cotal couldn't set up the agent app connectors on this computer.", change: "Set up the agent app connectors again." },
        { step: "spaces", outcome: "fix", spaces: ["team"], found: "1 space has stopped on this computer.", change: "Start those spaces again." },
      ] });
      if (r.op === "repair-apply" && options.seedFailed) {
        if (options.seedRepairFails) return ok({ repaired: false, steps: [
          { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." },
          { step: "connectors", outcome: "fix", found: "Cotal couldn't set up the agent app connectors on this computer.", failed: "Cotal couldn't set up the agent app connectors. Details shows what the background service said.", detail: SEED_REASON },
          { step: "spaces", outcome: "fix", spaces: ["team"], found: "1 space has stopped on this computer.", change: "Start those spaces again." },
        ] });
        options.seedFailed = false; managers.set(manager.space, manager);
        return ok({ repaired: true, remaining: [], steps: [
          { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." },
          { step: "connectors", outcome: "fix", found: "Cotal couldn't set up the agent app connectors on this computer.", changed: "The agent app connectors were set up again." },
          { step: "spaces", outcome: "fix", spaces: ["team"], found: "1 space has stopped on this computer.", changed: "Those spaces were started again." },
        ] });
      }
      if (r.op === "repair-plan") return ok({ digest: "d".repeat(64), steps: options.removedAccount ? [
        { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." },
        { step: "account", outcome: "needs-you", space: COTAL_CLOUD_IDP, found: "This computer was removed from your account. Sign in to add it back." },
      ] : options.recovery ? [
        { step: "service-owner", outcome: "fix", consent: "takeover", owner: { kind: "cli" }, agents: [{ space: "team", name: "reviewer", application: "Claude Code" }], found: "A command-line install of Cotal runs the background service.", change: "Use this app for the background service. 1 agent stops." },
        { step: "service-running", outcome: "ok", found: "Checked after the service is set up." },
      ] : [
        { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." },
        stopped ? { step: "service-running", outcome: "fix", found: "The background service is not running.", change: "Start the background service." } : { step: "service-running", outcome: "ok", found: "The background service is running." },
      ] });
      if (r.op === "repair-apply") {
        if (options.recovery) { options.recovery = false; return ok({ repaired: true, steps: [{ step: "service-owner", outcome: "fix", found: "A command-line install of Cotal runs the background service.", changed: "This app now runs the background service. 1 space was kept." }] }); }
        const wasStopped = stopped; stopped = false;
        return ok({ repaired: true, steps: [
          { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." },
          wasStopped ? { step: "service-running", outcome: "fix", found: "The background service is not running.", changed: "The background service was started." } : { step: "service-running", outcome: "ok", found: "The background service is running." },
        ] });
      }
      if (!installed) return { v: 1, event: "result", ok: false, error: { code: "NOT_RUNNING", message: "The background service is not running on this computer. Choose Start service to set it up and start it." } } satisfies Frame;
      if (r.op === "logout-review") {
        return ok(logoutReviewFixture(r.idp, r.localOnly ? "local-only" : "ordinary"));
      }
      if (r.op === "logout") {
        if (options.logoutError) {
          const out = typeof options.logoutError === "function" ? options.logoutError(r) : options.logoutError;
          if (out) return { v: 1, event: "result", ok: false, error: out } satisfies Frame;
        }
        managers.clear();
        options.account = { idpUrl: r.idp ?? COTAL_CLOUD_IDP, mode: "signed-out", hostSupport: "unknown", spaces: [] };
        return ok({ idp: r.idp ?? COTAL_CLOUD_IDP, localLoginCleared: true, idpSessionRevoked: !(r as Record<string, unknown>).localOnly, disconnectedSpaces: ["team"] });
      }
      if (stopped) return { v: 1, event: "result", ok: false, error: { code: "NOT_RUNNING", message: "The background service is installed but stopped. Choose Start service to start it.", ...(stoppedByYou ? { detail: { installed: true, stopped: "by-you", ...(options.account?.mode !== "signed-out" ? { account: { idpUrl: String(options.account?.idpUrl ?? COTAL_CLOUD_IDP) } } : {}) } } : {}) } } satisfies Frame;
      const statusPayload = () => options.homeStatus ?? ({ ...(options.recovery ? { recovery: { reason: "another-installation", owner: { kind: "cli" } } } : {}), account: options.account ? { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "static", hostSupport: "none", spaces: [], ...options.account } : undefined, state: "ready", ...(options.agentsRead ? { agents: [] } : {}), version: options.mismatch ? "old" : (options.appVersion ?? "test"), update: update ?? (options.registryLatest ? { channel: "desktop", current: options.appVersion ?? "test", latest: options.registryLatest, automatic: false, notify: true, lastResult: "available" } : undefined), managers: managerRows ?? (options.seedFailed ? [{ space: "team", state: "refused", restarts: 0, hostingIntent: true, reason: SEED_REASON, next: "correct the connector cause, run `cotal ext seed --repair` with the daemon's installed CLI, then retry setup; the daemon will retry automatically" }] : options.managerRefused ? [{ space: "team", state: "refused", restarts: 3, reason: "Manager cleanup identity differs from its recorded instance", next: "inspect the registration, then run `cotal endpoint deregister manager i-old --space team --yes`" }] : options.managerStarting ? [{ space: "team", state: "starting", reason: options.managerStarting.reason, observedAt: new Date(now - options.managerStarting.startedAgoMs).toISOString() }] : [...managers.values()]), ...options.serviceControl?.({ op: "status" }) });
      if (r.op === "status-watch") {
        if (options.interrupted) return { v: 1, event: "result", ok: false, error: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." } };
        if (options.statusError) return { v: 1, event: "result", ok: false, error: { code: typeof options.statusError === "string" ? options.statusError : "NOT_ANSWERING", message: "The service did not answer.", ...statusErrorDetail() } };
        if (options.mismatch) {
          return {
            v: 1,
            event: "result",
            ok: false,
            error: {
              code: "VERSION_MISMATCH",
              message: "The running daemon and this app have different versions. Update them together before making changes.",
              native: { code: "UNKNOWN_OP", detail: { watchMode: "refused-unknown-op", appVersion: options.appVersion ?? "test", daemonVersion: "old" } },
            },
            result: { status: statusPayload() },
          } satisfies Frame;
        }
        let watchIndex = 0;
        pushWatchStatus = () => send({ v: 1, event: "status", ok: true, watchMode: "push", result: statusPayload() }, watchIndex++);
        pushWatchStatus();
        return await new Promise<Frame>(resolve => { closeWatch = resolve; });
      }
      if (r.op === "status") {
        // Refuses `status` alone, so a watch the window already holds keeps answering. Unset, it changes nothing.
        if (options.statusOnlyError) return { v: 1, event: "result", ok: false, error: { code: options.statusOnlyError, message: "The service did not answer.", ...statusErrorDetail() } };
        if (options.serviceState === "missing-receipt") return { v: 1, event: "result", ok: false, error: { code: "NOT_RUNNING", message: "The background service is not running on this computer. Choose Start service to set it up and start it." } } satisfies Frame;
        if (options.interrupted) return { v: 1, event: "result", ok: false, error: { code: "SETUP_INTERRUPTED", message: "Run the installer again to finish updating Cotal." } };
        if (options.statusError) return { v: 1, event: "result", ok: false, error: { code: typeof options.statusError === "string" ? options.statusError : "NOT_ANSWERING", message: "The service did not answer.", ...statusErrorDetail() } };
        return ok(statusPayload());
      }
      if (r.op === "spaces") return ok({ ...((options.otherProviderFailed || options.ownProviderFailed || options.oldDaemon) && r.refresh ? { refresh: "partial", ...(options.oldDaemon ? {} : { failedProviders: [options.ownProviderFailed ? COTAL_CLOUD_IDP : "https://hack.cotal.ai/api/auth"] }) } : {}), spaces: Array.from({ length: options.count ?? 1 }, (_, i) => ({ space: i ? "other" : "team", catalogId: i ? "sp_other" : "sp_team", label: i ? "Other team" : options.label ?? "My team", kind: !i && options.kind !== undefined ? options.kind : options.personal && !i ? "personal" : "team", role: "owner", mode: "user", idp: options.provider ?? COTAL_CLOUD_IDP })) });
      if (r.op === "name") return ok({ computer: r.name ?? "My computer" });
      if (r.op === "service-status") return ok({ state: options.serviceState ?? "disconnected" });
      if (options.account?.spaces && Array.isArray(options.account.spaces) && options.account.spaces.some(row => row.windowsActivationDeferred === true)) {
        const line = { id: "agent-reviewer", label: "reviewer", kind: "agent" };
        if (r.op === "service") return ok({ availability: "running", version: "test", kind: "app", own: true, identityKnown: true, agents: [line.label], lines: [line] });
        if (r.op === "restart") return ok(r.confirm === true ? { state: "restarted" } : { state: "needs-confirm", agents: [line.label], lines: [line] });
      }
      if (r.op === "service-disconnect-review") return ok({ kind: "service-disconnect-review", space: r.space, agents: [] });
      if (r.op === "service-disconnect") { managers.delete(String(r.space)); return ok({ state: "disconnected" }); }
      if (r.op === "login") {
        send({ v: 1, event: "login-prompt", prompt: { verificationUriComplete: "https://example.com/device?user_code=ABCD", userCode: "ABCD", expiresAt: new Date(now + 581000).toISOString() } }, 0);
        await new Promise<void>(resolve => { releaseLogin = resolve; }); return options.loginReason ? ok({ outcome: "failed", reason: options.loginReason, message: `Exact sign-in reason: ${options.loginReason}` }) : ok({ outcome: "signed-in", ...(options.switched || options.credentialsKept ? { previousSub: "previous-account" } : {}), ...(options.credentialsKept ? { credentialsKept: options.credentialsKept } : {}) });
      }
      if (r.op === "setup") {
        const metadata = [
          { step: "install", outcome: "ready", detail: "service" },
          { step: "sign-in", outcome: "already-signed-in", detail: "session" },
          { step: "discover", outcome: "registered", detail: "space" },
          { step: "manager", outcome: "running", detail: "application check" },
        ] as const;
        metadata.forEach((progress, i) => send({ v: 1, event: "setup-progress", line: `opaque diagnostic ${i}`, progress }, i));
        send({ v: 1, event: "setup-progress", line: "discover: still waiting for the sign-in provider (10 s)", progress: { step: "discover", outcome: "running", detail: "still waiting for the sign-in provider (10 s)" } }, metadata.length);
        await new Promise<void>(resolve => { releaseSetup = resolve; });
        if (options.setupCode) return { v: 1, event: "result", ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: `Exact setup reason: ${options.setupCode}`, native: { code: options.setupCode } } };
        assert.ok(r.space);
        const added = r.space === manager.space ? manager : { ...manager, space: r.space, instanceId: `instance-${r.space}` };
        managers.set(added.space, added);
        if (options.account?.hostSupport === "supported" && Array.isArray(options.account.spaces)) {
          options.account.spaces = [...options.account.spaces.filter(row => row.space !== added.space), { space: added.space, desired: true, observed: "connected" }];
        }
        return ok({ launchReady: true, manager: added });
      }
      // The setup cells' window may read its agent apps once the bridge answers; none are installed here.
      if (options.setup && r.op === "agent-apps") return ok({ management: "local", apps: [] });
      throw new Error(`Unexpected ${r.op}`);
    },
  };
  const NativeURL = win.URL;
  win.URL = class extends NativeURL {
    constructor(value: string | URL, base?: string | URL) {
      if (/^cotal:/i.test(String(value))) throw new Error("Custom-scheme URL parsing unavailable");
      super(value, base);
    }
  };
  if (options.finishedStoppedUpdate) win.localStorage.setItem("finished-stopped-update", options.finishedStoppedUpdate);
  if (options.sessionStorageThrows) Object.defineProperty(win, "sessionStorage", { get() { throw new Error("Session storage is unavailable."); } });
  // A reload of the same window keeps its storage: both kinds carry over.
  for (const [key, value] of Object.entries(options.storageFrom?.local ?? {})) win.localStorage.setItem(key, value);
  if (!options.sessionStorageThrows) for (const [key, value] of Object.entries(options.storageFrom?.session ?? {})) win.sessionStorage.setItem(key, value);
  win.eval(await bundle); await settle();
  const node = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
  const click = async (id: string) => { node<HTMLButtonElement>(id).click(); await settle(); };
  const finishOwnership = async () => { assert.ok(releaseOwnership); releaseOwnership(); await settle(); };
  const pauseCheck = () => { holdManualCheck = true; };
  const finishCheck = async () => { assert.ok(releaseManualCheck); holdManualCheck = false; releaseManualCheck(); await settle(); };
  const finishPolicy = async () => { assert.ok(releasePolicy); options.policyHold = false; releasePolicy(); await settle(); };
  const pauseAutomaticCheck = () => { holdAutomaticCheck = true; };
  const finishAutomaticCheck = async () => { assert.ok(releaseAutomaticCheck); holdAutomaticCheck = false; releaseAutomaticCheck(); await settle(); };
  // Setup moves on. The window is told nothing: it learns only through what it already does.
  function moveSetup(setup: NonNullable<typeof options.setup>, after: Partial<typeof options> = {}) {
    Object.assign(options, after, { setup });
    if (after.installed !== undefined) installed = after.installed;
    if (after.connected) managers.set(manager.space, manager);
  }
  // The window's own poll with no new status frame pushed first.
  const quietTick = async () => { if (options.setup) await runDue(); else await tick?.(); await settle(); };
  const holdNextResultRead = () => { options.holdResultRead = true; };
  const finishResultRead = async () => { assert.ok(releaseResultRead, "a result read is held"); const release = releaseResultRead; releaseResultRead = undefined; release(); await settle(); };
  const storage = () => ({ local: { ...win.localStorage }, session: options.sessionStorageThrows ? {} : { ...win.sessionStorage } }) as { local: Record<string, string>; session: Record<string, string> };
  const retainedAttempt = () => retained?.attempt;
  return { moveSetup, quietTick, retainedAttempt, holdNextResultRead, finishResultRead, receiptReads, storage, finishPolicy, finishOwnership, pauseCheck, finishCheck, pauseAutomaticCheck, finishAutomaticCheck, failApply, returnApply, holdApply, push: async () => { pushWatchStatus?.(); await settle(); }, dom, doc, node, click, calls, urls, nativeCalls, checkArgs, applyArgs, moveArgs, options, connect: () => { managers.set(manager.space, manager); }, arm: () => { installed = true; stopped = false; stoppedByYou = false; }, stop: () => { stopped = true; stoppedByYou = false; pushWatchStatus = undefined; closeWatch?.({ v: 1, event: "result", ok: true, result: { closed: true, watchMode: "push" } }); closeWatch = undefined; return new Promise(resolve => realTimeout(resolve, 0)); }, stopByYou: () => { stopped = true; stoppedByYou = true; pushWatchStatus = undefined; closeWatch?.({ v: 1, event: "result", ok: true, result: { closed: true, watchMode: "push" } }); closeWatch = undefined; return new Promise(resolve => realTimeout(resolve, 0)); }, emit: async (event: string, payload: unknown = null) => { fire(event, payload); await settle(); }, copied: () => copied, advance: (ms: number) => { now += ms; clock?.(); }, tick: async () => { pushWatchStatus?.(); if (options.setup) await runDue(); else await tick?.(); await settle(); }, login: async () => { assert.ok(releaseLogin); releaseLogin(); await settle(); }, setup: async () => { assert.ok(releaseSetup); releaseSetup(); await settle(); } };
}

const installerStatus: UpdateStatus = { channel: "desktop", current: "0.164.7", latest: "0.165.0", lastCheck: "2026-11-14T07:00:00Z", lastResult: "available", automatic: false, notify: true };
for (const mode of ["unconfigured", "pending", "native-error", "policy-error"] as const) {
  test(`installer-only ${mode} keeps the registry summary notice link and notification control`, async () => {
    const a = await app({ installed: true, connected: true, appVersion: "0.164.7", update: installerStatus, nativeCheckPending: mode === "pending", nativeCheckError: mode === "native-error", policyError: mode === "policy-error" });
    try {
      assert.equal(a.node("update-banner").hidden, false);
      await a.emit("desktop-open-settings");
      assert.equal(a.node("settings-update-summary").textContent, "Version 0.165.0 is available.");
      assert.equal(a.node("update-preference-label").textContent, "Notify me about updates");
      assert.equal(a.node<HTMLInputElement>("update-preference").checked, true);
      assert.equal(a.node<HTMLInputElement>("update-preference").disabled, false);
      assert.equal(a.node("settings-download-row").hidden, false);
      assert.equal(a.node<HTMLButtonElement>("settings-download").disabled, false);
      assert.notEqual(a.node("settings-last-check").textContent, "Not checked yet");
      assert.ok(!a.nativeCalls.includes("app_update_download"));
    } finally { a.dom.window.close(); }
  });
}
test("unconfigured notifications can be restored without changing shared auto", async () => {
  const a = await app({ installed: true, connected: true, appVersion: "0.164.7", autoUpdates: false, update: { ...installerStatus, notify: false } });
  try {
    assert.equal(a.node("update-banner").hidden, true);
    await a.emit("desktop-open-settings");
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, false);
    a.node<HTMLInputElement>("update-preference").checked = true;
    a.node("update-preference").dispatchEvent(new a.dom.window.Event("change")); await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(a.calls.filter(call => call.op === "update-policy").at(-1))), { op: "update-policy", notify: true });
    assert.ok(!a.calls.some(call => call.op === "update-policy" && call.auto !== undefined));
    await a.click("view-connection");
    assert.equal(a.node("update-banner").hidden, false);
  } finally { a.dom.window.close(); }
});
for (const outcome of ["preparing", "failed", "invoke-error", "current"] as const) {
  const delay = (outcome === "current" ? 60 : 5) * 60_000;
  test(`automatic update check retries ${outcome} and finds the published manifest`, async () => {
    const a = await app({ installed: true, connected: true, autoUpdates: false,
      appUpdate: { phase: outcome === "invoke-error" ? "failed" : outcome }, nativeCheckError: outcome === "invoke-error" });
    try {
      assert.deepEqual(a.checkArgs, [{ manual: false }], "checks at launch");
      a.options.appUpdate = { phase: "available", version: "0.999.0" };
      a.options.nativeCheckError = false;
      a.advance(delay - 1);
      await a.tick();
      assert.equal(a.checkArgs.length, 1, "does not poll per status frame before its deadline");
      a.advance(1);
      await a.tick();
      assert.deepEqual(a.checkArgs, [{ manual: false }, { manual: false }], `rechecks after ${delay / 60_000} minutes`);
      await a.emit("desktop-open-settings");
      assert.match(a.node("settings-update-summary").textContent!, /Version 0\.999\.0 is available/);
      await a.tick();
      assert.equal(a.checkArgs.length, 2, "the available result ends the short retry");
    } finally { a.dom.window.close(); }
  });
}

for (const phase of ["current", "failed"] as const) {
  test(`configured Check now dispatches a manual native request after automatic ${phase}`, async () => {
    const a = await app({ installed: true, connected: true, autoUpdates: false, appUpdate: { phase, reason: "Network unavailable", checkedAt: Date.now() } });
    try {
      await a.emit("desktop-open-settings");
      await a.click("check-updates");
      assert.equal(a.checkArgs.length, 2, "manual check must bypass the automatic timer");
      assert.equal(a.checkArgs[1]!.manual, true, "the manual request is unchanged");
      assert.ok(!a.calls.some(call => call.op === "update-latest"), "configured manifest checks do not use the installer release feed");
      await a.tick();
      assert.equal(a.checkArgs.length, 2, "manual checks do not trigger another immediate automatic check");
    } finally { a.dom.window.close(); }
  });
}

test("manual updater explains why a busy app cannot check", async () => {
  const a = await app({ installed: true, appUpdate: { phase: "current", checkedAt: Date.now() } });
  try {
    await a.click("connect");
    assert.equal(a.calls.filter(call => call.op === "setup").length, 1);
    await a.emit("desktop-open-settings");
    await a.click("check-updates");
    assert.match(a.node("settings-message").textContent!, /Finish the current operation.*check for updates/, "busy Check now is not silent");
    assert.equal(a.checkArgs.length, 1, "does not start a second operation while busy");
    await a.setup();
    assert.equal(a.node("settings-message").textContent, "", "the refusal clears after the operation finishes");
    await a.click("check-updates");
    assert.deepEqual(a.checkArgs, [{ manual: false }, { manual: true }]);
    assert.match(a.node("settings-update-summary").textContent!, /up to date/);
  } finally { a.dom.window.close(); }
});

test("manual updater visibly repeats a check for the same version in the same minute", async () => {
  const checkedAt = Date.UTC(2026, 10, 28, 22, 14, 1);
  const a = await app({ installed: true, connected: true, appUpdate: { phase: "available", version: "0.165.0", checkedAt } });
  try {
    await a.emit("desktop-open-settings");
    const previous = a.node("settings-last-check").textContent;
    const summary = a.node("settings-update-summary");
    assert.match(summary.textContent!, /0\.165\.0/);
    a.pauseCheck();
    a.advance(2000);
    a.options.appUpdate = { phase: "available", version: "0.165.0", checkedAt: checkedAt + 2000 };
    await a.click("check-updates");
    assert.deepEqual(a.checkArgs, [{ manual: false }, { manual: true }]);
    assert.match(summary.textContent!, /Checking.*updates/, "the old summary gives way to a visible check before IPC returns");
    assert.equal(a.node<HTMLButtonElement>("check-updates").disabled, false, "another click can get a visible already-checking answer");
    await a.click("check-updates");
    assert.match(summary.textContent!, /Already checking.*updates/i);
    assert.equal(a.checkArgs.length, 2, "does not duplicate an in-flight check");
    await a.finishCheck();
    assert.match(summary.textContent!, /0\.165\.0/);
    assert.notEqual(a.node("settings-last-check").textContent, previous, "a same-minute refresh visibly updates the check time");
  } finally { a.dom.window.close(); }
});

test("Check now is not turned away while the background read of the update preference waits for a request slot", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: { phase: "current" }, policyPending: true });
  try {
    await a.emit("desktop-open-settings");
    assert.deepEqual(a.checkArgs, [{ manual: false }], "the automatic check ran and its preference read is waiting");
    await a.click("check-updates");
    assert.doesNotMatch(a.node("settings-update-summary").textContent!, /Already checking/i, "a waiting background read is not another check");
    assert.match(a.node("settings-update-summary").textContent!, /Checking.*updates/);
    assert.deepEqual(a.checkArgs, [{ manual: false }, { manual: true }], "the person's check is sent");
  } finally { a.dom.window.close(); }
});

// A guard, not the proof of the fix: it passes without the change in checkAppUpdates, because the preference read was always awaited
// before the apply. It fails if the apply ever stops waiting for that read. The red test for the change is the one above.
test("an automatic update is applied once the preference read that waited for a request slot has answered", async () => {
  const a = await app({ installed: true, connected: true, platform: "darwin", appUpdate: { phase: "available", version: "0.165.0" }, policyHold: true });
  try {
    assert.deepEqual(a.checkArgs, [{ manual: false }]);
    assert.deepEqual(a.applyArgs, [], "an unread preference never decides to install");
    await a.finishPolicy();
    assert.deepEqual(a.applyArgs, [{ explicit: false }], "the answer that arrives late still starts the automatic install");
  } finally { a.dom.window.close(); }
});

test("manual updater offers one explicit install even when automatic updates are off", async () => {
  const a = await app({ installed: true, connected: true, platform: "darwin", autoUpdates: false, appUpdate: { phase: "current" } });
  try {
    await a.emit("desktop-open-settings");
    a.options.appUpdate = { phase: "available", version: "0.165.0" };
    await a.click("check-updates");
    assert.match(a.node("settings-update-summary").textContent!, /0\.165\.0/);
    assert.equal(a.node("restart-update").textContent, "Download update");
    assert.equal(a.node("settings-download-row").hidden, true, "there is no competing installer button");
    await a.emit("desktop-hidden");
    assert.deepEqual(a.applyArgs, [], "the off setting still blocks automatic installation");
    await a.click("restart-update");
    assert.deepEqual(a.applyArgs, [], "downloading does not install");
    assert.equal(a.node("restart-update").textContent, "Restart to update");
    await a.click("restart-update");
    assert.deepEqual(a.applyArgs, [{ explicit: true }]);
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, false);
  } finally { a.dom.window.close(); }
});

test("an unreadable automatic update preference is not off and does not block explicit installation", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: { phase: "available", version: "0.165.0" }, policyError: true });
  try {
    await a.emit("desktop-open-settings");
    const summary = a.node("settings-update-summary");
    assert.match(summary.textContent!, /Version 0\.165\.0 is available/);
    assert.doesNotMatch(summary.textContent!, /Automatic updates are off/, "an unreadable setting is being presented as off");
    assert.match(summary.textContent!, /Could not read the automatic update preference/);
    assert.equal(a.node("check-updates").textContent, "Check again");
    assert.ok(a.node("update-preference").closest("label")?.hidden, "the unavailable switch does not display a value");
    assert.equal(a.node("restart-update").hidden, false);
    await a.emit("desktop-hidden");
    assert.deepEqual(a.applyArgs, [], "unknown never grants unattended consent");
    await a.click("restart-update");
    assert.equal(a.node("restart-update").textContent, "Restart to update");
    await a.click("restart-update");
    assert.deepEqual(a.applyArgs, [{ explicit: true }]);

    a.options.policyError = false;
    await a.click("check-updates");
    assert.equal(a.checkArgs.at(-1)?.manual, true);
    assert.doesNotMatch(summary.textContent!, /Could not read/);
    assert.match(summary.textContent!, /close the window to update automatically/);
    assert.equal(a.node("check-updates").textContent, "Check now");
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, true);
    assert.equal(a.node("update-preference").closest("label")?.hidden, false);
  } finally { a.dom.window.close(); }
});

// The saved settings are damaged, and the service answers that the choice is unknown. Predictions: the switch is not
// shown, one button is, nothing is installed by itself, one press sends one set to on, and the switch comes back on.
test("a lost automatic update choice offers one button that turns automatic updates on", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: { phase: "available", version: "0.165.0" }, autoUpdates: "unknown" });
  try {
    await a.emit("desktop-open-settings");
    const sets = () => JSON.parse(JSON.stringify(a.calls.filter(call => call.op === "update-policy" && (call.auto !== undefined || call.notify !== undefined))));
    const button = a.node<HTMLButtonElement>("update-preference-on");
    assert.equal(a.node("update-policy").textContent, "Cotal couldn't read your automatic update setting, so it isn't installing updates by itself.");
    assert.equal(button.hidden, false);
    assert.equal(button.textContent, "Turn on automatic updates");
    assert.equal(a.node("update-preference-switch").hidden, true, "a choice nobody made is not shown as a switch");
    assert.equal(a.node("settings-update-summary").textContent, "Version 0.165.0 is available. Choose Download update.");
    assert.equal(a.node("check-updates").textContent, "Check now", "another check cannot repair the setting, so none is suggested");
    await a.emit("desktop-hidden");
    assert.deepEqual(a.applyArgs, [], "a lost choice never counts as on");
    assert.deepEqual(sets(), [], "showing the page saves nothing");
    await a.click("update-preference-on");
    assert.deepEqual(sets(), [{ op: "update-policy", auto: true }]);
    assert.equal(button.hidden, true);
    assert.equal(a.node("update-preference-switch").hidden, false);
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, true);
    assert.notEqual(a.node("update-policy").textContent, "Cotal couldn't read your automatic update setting, so it isn't installing updates by itself.");
  } finally { a.dom.window.close(); }
});

test("turning automatic updates on over a lost choice keeps the button and says why when it was not saved", async () => {
  const refused = "Cotal was saving the update settings at the same moment, so your choice wasn't saved. Try again.";
  const a = await app({ installed: true, connected: true, appUpdate: { phase: "current", checkedAt: 1 }, autoUpdates: "unknown",
    serviceControl: r => r.op === "update-policy" && r.auto !== undefined ? { error: { code: "CONFLICT", message: refused } } : undefined });
  try {
    await a.emit("desktop-open-settings");
    await a.click("update-preference-on");
    assert.equal(a.calls.filter(call => call.op === "update-policy" && call.auto !== undefined).length, 1);
    assert.equal(a.node("settings-message").textContent, refused);
    assert.equal(a.node("update-preference-on").hidden, false);
    assert.equal(a.node<HTMLButtonElement>("update-preference-on").disabled, false, "the person can press again");
    assert.equal(a.node("update-preference-switch").hidden, true);
  } finally { a.dom.window.close(); }
});

const policyReads = (a: { calls: Request[] }) => a.calls.filter(call => call.op === "update-policy").length;
const WAITING: AppUpdate = { phase: "available", version: "0.165.0" };

test("an unreadable automatic update preference is read again on the tick while an update waits, and installs nothing until a read answers on", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: WAITING, policyError: true });
  try {
    await a.emit("desktop-hidden");
    a.pauseAutomaticCheck();
    a.advance(3_600_000);
    const beforeCheck = policyReads(a);
    await a.tick();
    assert.equal(policyReads(a), beforeCheck, "no retry starts while an automatic check is in flight");
    await a.finishAutomaticCheck();
    for (let i = 0; i < 3; i++) {
      const before = policyReads(a);
      a.advance(60_000);
      await a.tick();
      assert.equal(policyReads(a) - before, 1, "one read of the preference per tick while it is unreadable and an update waits");
    }
    assert.deepEqual(a.applyArgs, [], "a read that keeps failing never counts as on");
    a.options.policyError = false;
    const before = policyReads(a);
    a.advance(60_000);
    await a.tick();
    assert.equal(policyReads(a) - before, 1);
    assert.deepEqual(a.applyArgs, [{ explicit: false }], "the read that answers on starts one automatic attempt through the existing path");
    a.advance(60_000);
    await a.tick();
    assert.equal(policyReads(a) - before, 1, "no further read once it answers");
  } finally { a.dom.window.close(); }
});

test("a lost automatic update choice is read again on the tick while an update waits, and installs nothing until a read answers on", async () => {
  let auto: boolean | "unknown" = "unknown";
  const a = await app({ installed: true, connected: true, appUpdate: WAITING, serviceControl: r => r.op === "update-policy" && r.auto === undefined && r.notify === undefined ? { v: 1, auto, notify: "unknown" } : undefined });
  try {
    await a.emit("desktop-hidden");
    for (let i = 0; i < 3; i++) {
      const before = policyReads(a);
      a.advance(60_000);
      await a.tick();
      assert.equal(policyReads(a) - before, 1, "one read per tick while the choice is unknown and an update waits");
    }
    assert.deepEqual(a.applyArgs, []);
    auto = true;
    const before = policyReads(a);
    a.advance(60_000);
    await a.tick();
    assert.equal(policyReads(a) - before, 1);
    assert.deepEqual(a.applyArgs, [{ explicit: false }], "a choice made outside the window is picked up by the next read");
  } finally { a.dom.window.close(); }
});

test("an unreadable automatic update preference that reads off again installs nothing and is not read again", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: WAITING, autoUpdates: false, policyError: true });
  try {
    await a.emit("desktop-hidden");
    a.options.policyError = false;
    const before = policyReads(a);
    a.advance(60_000);
    await a.tick();
    assert.equal(policyReads(a) - before, 1, "the retry reads the preference once it can");
    for (let i = 0; i < 3; i++) { a.advance(60_000); await a.tick(); }
    assert.equal(policyReads(a) - before, 1, "off is an answer: no further read");
    assert.deepEqual(a.applyArgs, [], "automatic updates off means nothing is applied by itself");
  } finally { a.dom.window.close(); }
});

test("an unreadable automatic update preference is not read again once the update stops waiting", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: WAITING, policyError: true });
  try {
    const before = policyReads(a);
    a.advance(60_000);
    await a.tick();
    assert.equal(policyReads(a) - before, 1, "it is read again while the update waits");
    a.options.appUpdate = { phase: "current" };
    a.advance(3_600_000);
    await a.tick();
    const settled = policyReads(a);
    for (let i = 0; i < 3; i++) { a.advance(60_000); await a.tick(); }
    assert.equal(policyReads(a), settled, "nothing waits, so nothing is read");
    assert.deepEqual(a.applyArgs, []);
  } finally { a.dom.window.close(); }
});

test("an unreadable automatic update preference read that has not answered is not started again by the next tick", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: WAITING, policyError: true });
  try {
    a.options.policyPending = true;
    const before = policyReads(a);
    for (let i = 0; i < 4; i++) { a.advance(60_000); await a.tick(); }
    assert.equal(policyReads(a) - before, 1, "one read in flight at a time");
    assert.deepEqual(a.applyArgs, []);
  } finally { a.dom.window.close(); }
});

function assertHomeUpdate(a: Awaited<ReturnType<typeof app>>, copy: string, action: string) {
  assert.equal(a.node("update-banner").hidden, false);
  assert.equal(a.node("update-banner-copy").textContent, copy);
  const buttons = [...a.node("update-banner").querySelectorAll<HTMLButtonElement>("button:not([hidden])")].map(button => button.textContent);
  assert.deepEqual(buttons, [action, "Later"]);
  for (const label of ["Download update", "Restart to update", "Download installer", "Install again", "Retry download", "Try again", "Repair", "Settings"]) {
    if (copy.includes(label)) assert.ok(buttons.includes(label), `The banner names an action it does not offer: ${label}`);
  }
}

for (const [phase, preference, copy, action] of [
  ["available", "on", "Version 0.165.0 is available. Download update, or close the window to update automatically.", "Download update"],
  ["available", "off", "Version 0.165.0 is available. Automatic updates are off. Choose Download update.", "Download update"],
  ["available", "unreadable", "Version 0.165.0 is available. Choose Download update. Could not read the automatic update preference.", "Download update"],
  ["ready", "on", "Cotal 0.165.0 is downloaded and verified. Restart to update, or close the window to update automatically.", "Restart to update"],
  ["ready", "off", "Cotal 0.165.0 is downloaded and verified. Choose Restart to update.", "Restart to update"],
  ["ready", "unreadable", "Cotal 0.165.0 is downloaded and verified. Choose Restart to update. Could not read the automatic update preference.", "Restart to update"],
] as const) {
  test(`Home update banner shares Settings copy: ${phase}, ${preference}`, async () => {
    const a = await app({ installed: true, connected: true, autoUpdates: preference !== "off", policyError: preference === "unreadable", appUpdate: { phase, version: "0.165.0" } });
    try {
      assertHomeUpdate(a, copy, action);
      assert.notEqual(a.node("connection-title").textContent, "Cotal is updating");
      await a.emit("desktop-open-settings");
      assert.equal(a.node("settings-update-summary").textContent, copy);
    } finally { a.dom.window.close(); }
  });
}

test("Home update banner shares Settings copy for a ready update on Windows", async () => {
  const a = await app({ installed: true, connected: true, platform: "win32", appUpdate: { phase: "ready", version: "0.165.0" } });
  try {
    const copy = "Cotal 0.165.0 is downloaded and verified. Restart to update, or close the window to update automatically.";
    assertHomeUpdate(a, copy, "Restart to update");
    await a.emit("desktop-open-settings");
    assert.equal(a.node("settings-update-summary").textContent, copy);
    assert.equal(a.node("restart-update").textContent, "Restart to update");
  } finally { a.dom.window.close(); }
});

for (const [kind, phase, reason, receiptReason, action] of [
  ["Settings action", "available", "This app needs administrator permission to update. Update from Settings or use the installer.", undefined, "Download update"],
  ["installer action", "ready", "This app needs administrator permission to update. Use Restart to update or the installer.", undefined, "Restart to update"],
  ["wrong-phase action", "available", "An app operation is still running. Finish it, then choose Restart to update.", undefined, "Download update"],
  ["interrupted setup", "available", undefined, "Setup code 25: Setup stopped after replacing files.", "Install again"],
  ["still-closing receipt", "available", undefined, "Setup code 24: A program is still closing.", undefined],
  ["occupied update receipt", "available", undefined, "Setup code 20: An agent is running.", "Download update"],
] as const) {
  test(`Home update banner keeps existing copy for ${kind}`, async () => {
    const appReceipt: AppUpdateReceipt | undefined = receiptReason
      ? { schema: 1, from: "0.164.0", target: "0.165.0", phase: "failed", reopen: false, reason: receiptReason } : undefined;
    const a = await app({ installed: true, connected: true, appVersion: "0.164.0", autoUpdates: false, appReceipt, appUpdate: { phase, version: "0.165.0", reason } });
    try {
      if (action === undefined) assert.equal(a.node("update-banner").hidden, true);
      else assertHomeUpdate(a, "Cotal 0.165.0 is available.", action);
    } finally { a.dom.window.close(); }
  });
}

test("Home update banner stays hidden for an unconfirmed service receipt", async () => {
  const appReceipt: AppUpdateReceipt = { schema: 1, from: "0.163.0", target: "0.164.0", phase: "installed", reopen: false, code: 23, outcome: "started-unconfirmed" };
  const a = await app({ installed: true, connected: true, appVersion: "0.164.0", autoUpdates: false, appReceipt, appUpdate: { phase: "available", version: "0.165.0" } });
  try {
    assert.equal(a.node("update-banner").hidden, true);
  } finally { a.dom.window.close(); }
});

test("Home update banner shares a Windows wait reason that needs no other action", async () => {
  const reason = "writer still uses files that this update replaces, so the update installs when it finishes. Nothing is stopped.";
  const a = await app({ installed: true, connected: true, platform: "win32", appUpdate: { phase: "available", version: "0.165.0", reason, reasonCode: "agents-running" } });
  try {
    const copy = `Version 0.165.0 is available. ${reason}`;
    assertHomeUpdate(a, copy, "Download update");
    await a.emit("desktop-open-settings");
    assert.equal(a.node("settings-update-summary").textContent, copy);
  } finally { a.dom.window.close(); }
});

test("manual updater puts a failed check beside the check button and recovers on retry", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: { phase: "current", checkedAt: Date.now() } });
  try {
    await a.emit("desktop-open-settings");
    a.options.nativeCheckError = true;
    await a.click("check-updates");
    assert.match(a.node("settings-message").textContent!, /Could not check for updates.*Native check unavailable/);
    assert.ok(a.node("settings-message").closest('section[aria-labelledby="updates-heading"]'));
    a.options.nativeCheckError = false;
    await a.click("check-updates");
    assert.equal(a.node("settings-message").textContent, "");
    assert.match(a.node("settings-update-summary").textContent!, /up to date/);
  } finally { a.dom.window.close(); }
});

test("manual updater offers Move to Applications for a disk-image copy", async () => {
  const a = await app({ installed: true, connected: true, platform: "darwin", autoUpdates: false, appUpdate: { phase: "current" } });
  const update = { phase: "available", version: "0.165.0", moveRequired: true,
    reason: "This copy is running from a disk image or a temporary App Translocation folder. Move it to Applications to update it." } satisfies AppUpdate & { moveRequired: boolean };
  try {
    await a.emit("desktop-open-settings");
    a.options.appUpdate = update;
    await a.click("check-updates");
    const move = [...a.doc.querySelectorAll<HTMLButtonElement>('section[aria-labelledby="updates-heading"] button')].filter(button => !button.hidden && button.textContent === "Move to Applications");
    assert.equal(move.length, 1, "a disk-image check offers a Settings move action even without a launch offer");
    assert.equal(a.node("restart-update").hidden, true);
    assert.equal(a.node("settings-download-row").hidden, true);
    await a.click(move[0]!.id);
    assert.equal(a.nativeCalls.filter(call => call === "move_to_applications").length, 1);
    assert.match(a.node("settings-update-summary").textContent ?? "", /This copy is running from a disk image or a temporary App Translocation folder\. Move it to Applications to update it\./, "the same sentence family as setup's refusal");
    assert.deepEqual(a.applyArgs, []);
    assert.ok(!a.calls.some(call => ["login", "install", "setup"].includes(call.op)));
  } finally { a.dom.window.close(); }
});

for (const [code, button] of [["MOVE_DESTINATION_EXISTS", "Open Cotal from Applications"], ["MOVE_NOT_PERMITTED", undefined], ["MOVE_REOPEN_FAILED", "Open Cotal from Applications"], ["MOVE_COPY_FAILED", "Move to Applications"], ["MOVE_COPY_INCOMPLETE", "Move to Applications"], ["MOVE_QUARANTINE_KEPT", "Move to Applications"]] as const) test(`a Settings move that fails with ${code} shows its own sentence and ${button ?? "no button"}`, async () => {
  const a = await app({ installed: true, connected: true, platform: "darwin", autoUpdates: false, appUpdate: { phase: "current" }, moveFails: `${code}: native sentence` });
  try {
    await a.emit("desktop-open-settings");
    a.options.appUpdate = { phase: "available", version: "0.165.0", moveRequired: true } as AppUpdate;
    await a.click("check-updates");
    await a.click("move-update");
    assert.equal(a.node("settings-message").textContent, refusalView(code).description, "the code's own sentence, not the native text");
    assert.equal(a.node("move-update").hidden, !button, button ? "one step that can work" : "no button that cannot work");
    if (button) {
      assert.equal(a.node("move-update").textContent, button);
      await a.click("move-update");
      assert.equal(a.nativeCalls.filter(call => call === "open_installed_app").length, button === "Open Cotal from Applications" ? 1 : 0);
    }
  } finally { a.dom.window.close(); }
});
// The banner's move is the same step as Settings: the same refusal sentence (on the main screen, where it was
// chosen), the same next button, and no button when the refusal has no step this window can take.
for (const [code, button] of [["MOVE_DESTINATION_EXISTS", "Open Cotal from Applications"], ["MOVE_NOT_PERMITTED", undefined], ["MOVE_COPY_FAILED", "Move to Applications"]] as const) test(`a banner move that fails with ${code} says why on the main screen and offers ${button ?? "no button"}`, async () => {
  const a = await app({ installed: true, connected: true, platform: "darwin", autoUpdates: false, appUpdate: { phase: "available", version: "0.165.0", moveRequired: true }, moveFails: `${code}: native sentence` });
  try {
    assert.equal(a.node("update-banner").hidden, false);
    assert.equal(a.node("update-move").hidden, false);
    assert.equal(a.node("update-download").hidden, true, "no installer where the app updates itself");
    await a.click("update-move");
    assert.equal(a.node("notice").textContent, refusalView(code).description, "the code's own sentence on the main screen");
    assert.equal(a.node("update-move").hidden, !button, button ? "one step that can work" : "no button that cannot work");
    assert.equal(a.node("update-download").hidden, true);
    if (button) {
      assert.equal(a.node("update-move").textContent, button);
      await a.click("update-move");
      assert.equal(a.nativeCalls.filter(call => call === "open_installed_app").length, button === "Open Cotal from Applications" ? 1 : 0);
    }
  } finally { a.dom.window.close(); }
});
// A move that fails with no step this window can take never leaves the banner on a bare version line: the
// refusal's sentence stays there while the move is still required, and the next completed check offers the
// move again.
for (const code of ["MOVE_NOT_PERMITTED", "MOVE_OPEN_FAILED"] as const) test(`after a banner move fails with ${code}, the banner keeps the reason until the next check offers Move again`, async () => {
  const a = await app({ installed: true, connected: true, platform: "darwin", autoUpdates: false, appUpdate: { phase: "available", version: "0.165.0", moveRequired: true }, moveFails: `${code}: native sentence` });
  try {
    await a.click("update-move");
    assert.equal(a.node("update-move").hidden, true, "no button that cannot work");
    assert.equal(a.node("update-banner").hidden, false);
    assert.equal(a.node("update-banner-copy").textContent, `Cotal 0.165.0 is available. ${refusalView(code).description}`, "the reason stays on the banner");
    a.options.moveFails = undefined;
    await a.emit("desktop-open-settings");
    await a.click("check-updates");
    assert.equal(a.node("move-update").hidden, false, "a completed check offers the move again");
    assert.equal(a.node("move-update").textContent, "Move to Applications");
  } finally { a.dom.window.close(); }
});
test("a move that answers MOVE_NOT_NEEDED keeps one Check again button, which checks for the update again", async () => {
  const a = await app({ installed: true, connected: true, platform: "darwin", autoUpdates: false, appUpdate: { phase: "available", version: "0.165.0", moveRequired: true }, moveFails: "MOVE_NOT_NEEDED: native sentence" });
  try {
    await a.click("update-move");
    assert.equal(a.node("update-move").hidden, false, "one step that can work");
    assert.equal(a.node("update-move").textContent, "Check again");
    assert.equal(a.node("update-banner-copy").textContent, `Cotal 0.165.0 is available. ${refusalView("MOVE_NOT_NEEDED").description}`);
    const checks = a.checkArgs.length;
    a.options.appUpdate = { phase: "available", version: "0.165.0" } as AppUpdate;
    await a.click("update-move");
    assert.equal(a.checkArgs.length, checks + 1, "Check again runs one update check");
    assert.equal(a.nativeCalls.filter(call => call === "move_to_applications").length, 1, "and no second move");
    assert.equal(a.node("update-move").hidden, true, "the copy no longer needs moving");
  } finally { a.dom.window.close(); }
});
// A copy that twice could not be confirmed won't be fixed by moving it a third time: the second refusal names
// a fresh download, and its one button opens the installer.
test("a second MOVE_QUARANTINE_KEPT offers Download installer instead of another move", async () => {
  const a = await app({ installed: true, connected: true, platform: "darwin", autoUpdates: false, appUpdate: { phase: "available", version: "0.165.0", moveRequired: true }, moveFails: "MOVE_QUARANTINE_KEPT: native sentence" });
  try {
    await a.click("update-move");
    assert.equal(a.node("notice").textContent, refusalView("MOVE_QUARANTINE_KEPT").description);
    assert.equal(a.node("update-move").textContent, "Move to Applications", "the first failure may be passing");
    await a.click("update-move");
    assert.equal(a.node("notice").textContent, refusalView("MOVE_QUARANTINE_REPEATED").description, "the second says what to do instead");
    assert.equal(a.node("update-move").textContent, "Download installer");
    const moves = a.nativeCalls.filter(call => call === "move_to_applications").length;
    await a.click("update-move");
    assert.equal(a.nativeCalls.filter(call => call === "move_to_applications").length, moves, "no third move");
    assert.equal(a.urls.length, 1, "the installer opens");
  } finally { a.dom.window.close(); }
});
test("in setup, a second MOVE_QUARANTINE_KEPT offers Download installer instead of another Try again", async () => {
  const a = await app({ installed: false, installCode: "TRANSIENT_LOCATION", moveFails: "MOVE_QUARANTINE_KEPT: native sentence" });
  try {
    await a.click("login");
    assert.equal(a.node("recover").dataset.action, "move");
    await a.click("recover");
    assert.equal(a.node("recover").dataset.action, "move", "the first failure may be passing");
    await a.click("recover");
    assert.equal(a.node("recover").dataset.action, "installer", "the second names a fresh download");
    assert.equal(a.node("recover").textContent, "Download installer");
  } finally { a.dom.window.close(); }
});

test("desktop updates wait while visible and use the manifest answer", async () => {
  const a = await app({ installed: true, connected: true, registryLatest: "0.166.0", appUpdate: { phase: "available", version: "0.165.0" } });
  try {
    assert.equal(a.nativeCalls.filter(call => call === "app_update_download").length, 0);
    assert.ok(a.nativeCalls.includes("app_update_apply"), "native side decides actual hidden-window admission");
    await a.emit("desktop-open-settings");
    assert.match(a.node("settings-update-summary").textContent!, /Version 0\.165\.0 is available/);
    assert.ok(!a.node("settings-update-summary").textContent!.includes("0.166.0"));
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, true);
    await a.tick(); await a.tick();
    assert.equal(a.nativeCalls.filter(call => call === "app_update_check").length, 1, "status polling adds no update polling");
  } finally { a.dom.window.close(); }
});

test("Mac and Windows restart are explicit native admission requests and hidden notification is automatic", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const a = await app({ installed: true, connected: true, platform, appUpdate: { phase: "ready", version: "0.165.0" } });
    try {
      await a.emit("desktop-open-settings");
      assert.equal(a.node("restart-update").hidden, false);
      await a.click("restart-update");
      assert.equal(a.applyArgs.at(-1)!.explicit, true);
      await a.emit("desktop-hidden");
      assert.equal(a.applyArgs.at(-1)!.explicit, false);
      assert.ok(!a.nativeCalls.includes("app_update_download"), "download only happens inside native install admission");
    } finally { a.dom.window.close(); }
  }
});

test("automatic tick retries wait ten minutes but hide, fresh check and button are immediate", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: { phase: "available", version: "0.165.0", reason: "Administrator permission is needed." } });
  try {
    const initial = a.applyArgs.length;
    for (let i = 0; i < 30; i++) { a.advance(1000); await a.tick(); }
    assert.equal(a.applyArgs.length, initial, "a standing refusal must not start one native attempt per status tick");
    await a.emit("desktop-hidden");
    assert.equal(a.applyArgs.length, initial + 1, "hide bypasses tick cooldown");
    await a.emit("desktop-open-settings");
    await a.click("check-updates");
    assert.equal(a.applyArgs.length, initial + 2, "fresh check bypasses tick cooldown");
    await a.click("restart-update");
    assert.equal(a.applyArgs.length, initial + 2, "manual download does not invoke apply");
    a.advance(600_001); await a.tick();
    assert.equal(a.applyArgs.length, initial + 3, "tick retries after ten minutes");
  } finally { a.dom.window.close(); }
});

const lateStatusReason = "The background service status did not answer within five seconds. No app files were changed.";

for (const reasonCode of ["status-timeout", undefined] as const) {
  test(reasonCode ? "Windows retries a late status answer at the ten-minute tick" : "Windows does not retry an unclassified failure at the ten-minute tick", async () => {
    const version = "0.165.0";
    const a = await app({ installed: true, connected: true, platform: "win32", appUpdate: { phase: "ready", version } });
    try {
      const initial = a.applyArgs.length;
      a.failApply({ phase: "failed", version, reason: lateStatusReason, reasonCode });
      await a.emit("desktop-hidden");
      assert.deepEqual(a.applyArgs.slice(initial), [{ explicit: false }], "closing starts one automatic attempt");
      a.advance(599_999);
      await a.tick();
      await a.emit("desktop-hidden");
      assert.equal(a.applyArgs.length, initial + 1, "ticks and hide events cannot retry before the cooldown");
      a.advance(1);
      const expected = reasonCode ? [{ explicit: false }, { explicit: false }] : [{ explicit: false }];
      await a.emit("desktop-hidden");
      assert.equal(a.applyArgs.length, initial + 1, "a hide event does not retry a failed update even after the cooldown");
      await a.tick();
      assert.deepEqual(a.applyArgs.slice(initial), expected, "the ten-minute tick retries only the typed timeout, once and automatically");
      await a.tick();
      assert.deepEqual(a.applyArgs.slice(initial), expected, "another tick at the same time does not attempt another retry");
      assert.equal(a.checkArgs.length, 1, "the retry does not await or start a fresh update check");
    } finally { a.dom.window.close(); }
  });
}

test("Windows Settings renders one full stop after a late status reason", async () => {
  const version = "0.165.0";
  const a = await app({ installed: true, connected: true, platform: "win32", appUpdate: { phase: "ready", version } });
  try {
    a.failApply({ phase: "failed", version, reason: lateStatusReason, reasonCode: "status-timeout" });
    await a.emit("desktop-hidden");
    await a.emit("desktop-open-settings");
    assert.equal(a.node("settings-update-summary").textContent, "Desktop update failed: The background service status did not answer within five seconds. No app files were changed. It will retry in about ten minutes.", "Settings uses one full stop and gives the timeout retry interval");
  } finally { a.dom.window.close(); }
});

test("Windows Settings keeps the next-check wording for other failures", async () => {
  const appUpdate: AppUpdate = { phase: "failed", version: "0.165.0", reason: "Signature verification failed." };
  const a = await app({ installed: true, connected: true, platform: "win32", appUpdate });
  try {
    await a.emit("desktop-open-settings");
    assert.equal(a.node("settings-update-summary").textContent, "Desktop update failed: Signature verification failed. It will retry at the next check.", "other Settings failures use one full stop and keep the next-check wording");
  } finally { a.dom.window.close(); }
});

test("Windows banner failure uses one full stop before Try again", async () => {
  const appUpdate: AppUpdate = { phase: "failed", version: "0.165.0", reason: "Signature verification failed." };
  const a = await app({ installed: true, connected: true, platform: "win32", appUpdate });
  try {
    await a.click("update-restart");
    assert.equal(a.applyArgs.at(-1)?.explicit, true, "the banner sends an explicit apply");
    assert.equal(a.node("notice").textContent, "Desktop update failed: Signature verification failed. Choose Try again.", "the returned banner failure uses one full stop");
  } finally { a.dom.window.close(); }
});

test("Windows Settings shows that the automatic retry is running", async () => {
  const version = "0.165.0";
  const a = await app({ installed: true, connected: true, platform: "win32", appUpdate: { phase: "ready", version } });
  try {
    a.failApply({ phase: "failed", version, reason: lateStatusReason, reasonCode: "status-timeout" });
    await a.emit("desktop-hidden");
    const attempts = a.applyArgs.length;
    const release = a.holdApply();
    try {
      a.advance(600_000);
      await a.tick();
      assert.equal(a.applyArgs.length, attempts + 1, "the automatic retry has reached native admission");
      await a.emit("desktop-shown");
      await a.emit("desktop-open-settings");
      assert.equal(a.node("settings-update-summary").textContent, "Trying the update again…", "Settings shows the current attempt while native admission is pending");
      await a.emit("desktop-update", { phase: "installing", version });
      assert.equal(a.node("settings-update-summary").dataset.updateState, "installing", "native install progress takes over after admission");
    } finally { release(); await settle(); }
  } finally { a.dom.window.close(); }
});

test("Windows Settings leaves retry progress when native finds the window open", async () => {
  const version = "0.165.0";
  const failure = { phase: "failed", version, reason: lateStatusReason, reasonCode: "status-timeout" } as const;
  const a = await app({ installed: true, connected: true, platform: "win32", appUpdate: { phase: "ready", version } });
  try {
    a.failApply(failure);
    await a.emit("desktop-hidden");
    const attempts = a.applyArgs.length;
    await a.emit("desktop-shown");
    a.advance(600_000);
    await a.tick();
    assert.equal(a.applyArgs.length, attempts, "an already observed open window defers the retry");

    // The window can also open before its shown notification reaches the page.
    a.returnApply(failure);
    const release = a.holdApply();
    try {
      await a.emit("desktop-hidden");
      await a.tick();
      assert.equal(a.applyArgs.length, attempts + 1, "native checks visibility again on the retry");
      await a.emit("desktop-shown");
      await a.emit("desktop-open-settings");
      assert.equal(a.node("settings-update-summary").textContent, "Trying the update again…", "the outstanding retry remains visible until native answers");
    } finally { release(); await settle(); }
    assert.equal(a.node("settings-update-summary").textContent, "Desktop update failed: The background service status did not answer within five seconds. No app files were changed. It will retry in about ten minutes.", "the returned native view replaces retry progress even without an update event");
  } finally { a.dom.window.close(); }
});

test("Windows Settings shows the wait reason if an agent starts before the retry", async () => {
  const version = "0.165.0";
  const reason = "upgrade_fixture still uses files that this update replaces, so the update installs when it finishes. Nothing is stopped.";
  const a = await app({ installed: true, connected: true, platform: "win32", appUpdate: { phase: "ready", version } });
  try {
    a.failApply({ phase: "failed", version, reason: lateStatusReason, reasonCode: "status-timeout" });
    await a.emit("desktop-hidden");
    const attempts = a.applyArgs.length;
    a.returnApply({ phase: "ready", version, reason });
    a.advance(600_000);
    await a.tick();
    assert.deepEqual(a.applyArgs.slice(attempts), [{ explicit: false }], "the retry asks native for automatic admission");
    await a.emit("desktop-shown");
    await a.emit("desktop-open-settings");
    assert.equal(a.node("settings-update-summary").textContent, `Cotal ${version} is downloaded and verified. ${reason}`, "the agent wait reason leaves the update ready instead of failed");
  } finally { a.dom.window.close(); }
});

test("relaunch after a refused Windows setup names running agents without immediately re-running apply", async () => {
  const reason = "Setup code 20: 1 agent(s) are running. Stop them and choose Retry.";
  const a = await app({
    installed: true,
    connected: true,
    platform: "win32",
    appReceipt: { schema: 1, from: "0.164.8", target: "0.165.0", phase: "failed", reopen: true, reason },
    appUpdate: { phase: "available", version: "0.165.0", reason },
  });
  try {
    assert.equal(a.applyArgs.length, 0, "post-refusal relaunch must not immediately re-invoke apply on startup");
    assert.match(a.node("applied-update").textContent!, /wasn't installed because an agent was using files it replaces/);
    for (let i = 0; i < 30; i++) { a.advance(1000); await a.tick(); }
    assert.equal(a.applyArgs.length, 0, "tick cooldown holds after a refused setup relaunch");
    await a.emit("desktop-open-settings");
    assert.match(a.node("settings-update-summary").textContent!, /Cotal 0\.165\.0 wasn't installed because an agent was using files it replaces/);
    assert.equal(a.node("restart-update").hidden, false);
    await a.click("restart-update");
    assert.equal(a.node("restart-update").textContent, "Restart to update");
    await a.click("restart-update");
    assert.equal(a.applyArgs.length, 1);
    assert.equal(a.applyArgs[0]!.explicit, true);
  } finally { a.dom.window.close(); }
});

for (const [code, reason] of [[21, "Close programs using this installation before retrying: node.exe (5724). No files were replaced."], [24, "Programs from this installation were still running. The previous version is still installed and its background service is running again."]] as const) {
  test(`Settings shows the held code ${code} refusal beside Try again`, async () => {
    const a = await app({ installed: true, connected: true, platform: "win32", appReceipt: { schema: 1, from: "0.164.8", target: "0.165.0", phase: "failed", reopen: true, reason: `Setup code ${code}: ${reason}` }, appUpdate: { phase: "available", version: "0.165.0" } });
    try {
      const home = a.node("applied-update").textContent;
      assert.match(home!, /choose Try again/);
      await a.emit("desktop-open-settings");
      assert.equal(a.node("settings-update-summary").textContent, home);
      assert.equal(a.node("restart-update").textContent, "Try again");
      await a.click("restart-update");
      assert.equal(a.applyArgs.length, 1);
    } finally { a.dom.window.close(); }
  });
}

for (const [code, reason] of [[21, "Close programs using this installation before retrying: node.exe (5724). No files were replaced."], [24, "Programs from this installation were still running. The previous version is still installed and its background service is running again."]] as const) {
  test(`Settings keeps Try again and shows one pending sentence while the code ${code} retry runs`, async () => {
    const a = await app({ installed: true, connected: true, platform: "win32", appReceipt: { schema: 1, from: "0.164.8", target: "0.165.0", phase: "failed", reopen: true, reason: `Setup code ${code}: ${reason}` }, appUpdate: { phase: "available", version: "0.165.0" } });
    try {
      await a.emit("desktop-open-settings");
      const release = a.holdApply();
      try {
        await a.click("restart-update");
        assert.equal(a.applyArgs.length, 1);
        assert.equal(a.node("restart-update").textContent, "Try again");
        assert.equal(a.node("restart-update").getAttribute("aria-busy"), "true");
        assert.equal(a.node("settings-update-summary").textContent, "Installing Cotal…");
        assert.equal(a.doc.querySelectorAll("#settings-panel [data-action-progress]").length, 1);
      } finally { release(); await settle(); }
      assert.equal(a.node("restart-update").getAttribute("aria-busy"), null);
    } finally { a.dom.window.close(); }
  });
}

// A deb or rpm without the system updater is installer-only: the native check answers unconfigured with the package-installer
// reason (src-tauri/src/update_view.rs `disabled`, returned by linux_update.rs `snapshot` when the build is not packaged).
const LINUX_INSTALLER_ONLY = { phase: "unconfigured", reason: "This Linux build cannot update itself because installing a deb or rpm requires administrator rights. Use the matching package installer." } as const;

test("Linux deb/rpm builds never request app replacement", async () => {
  const a = await app({ installed: true, connected: true, platform: "linux", appUpdate: LINUX_INSTALLER_ONLY });
  try {
    await a.emit("desktop-open-settings");
    await a.emit("desktop-hidden");
    assert.equal(a.node("restart-update").hidden, true);
    assert.equal(a.applyArgs.length, 0);
  } finally { a.dom.window.close(); }
});

// The packaged system updater offers its own install with an Update button that starts the system unit, never a replacement
// of the app; nothing starts until it is pressed. This is the control the installer-only case above must not show.
test("a Linux package with its system updater offers Update and starts nothing until it is pressed", async () => {
  const a = await app({ installed: true, connected: true, platform: "linux", appUpdate: { phase: "available", version: "0.165.0", policy: "on" } });
  try {
    await a.emit("desktop-open-settings");
    await a.emit("desktop-hidden");
    assert.equal(a.node("restart-update").hidden, false);
    assert.equal(a.node("restart-update").textContent, "Update");
    assert.equal(a.applyArgs.length, 0);
    assert.ok(!a.nativeCalls.includes("app_update_download"));
  } finally { a.dom.window.close(); }
});

// The Linux summary follows the switch. The summary reads the policy from the update view's own copy, so once the updater
// answers a switch with the policy that was asked for, the window writes it into that copy and announces that the preference
// was saved. Any other answer, a malformed one, one whose policy is unknown, or one with the other policy, is not a saved
// switch: the window says it couldn't confirm it, announces nothing, and leaves the copy as it was. The window reads nothing
// more: no check and no view read. Predictions, with 0.214.1 available:
//  - off to on, answered on: the summary reads "Cotal 0.214.1 is available."; "Update preference saved." is announced;
//  - on to off, answered off: it reads "Cotal 0.214.1 is available. Updating now requires administrator approval. Automatic
//    updates will stay off."; "Update preference saved." is announced;
//  - control: off to on, answered with a malformed {}: the summary stays "Cotal 0.214.1 is available. Updating now requires
//    administrator approval. Automatic updates will stay off."; the settings message reads "Cotal couldn’t confirm whether
//    automatic updates are on."; "Update preference saved." is not announced;
//  - off to on, answered with a complete answer whose policy is unknown: the same as the malformed control;
//  - off to on, answered off: the same as the malformed control;
//  - every row: 0 checks, 0 view reads and 0 installs.
const LINUX_AVAILABLE = "Cotal 0.214.1 is available.";
const LINUX_AVAILABLE_OFF = "Cotal 0.214.1 is available. Updating now requires administrator approval. Automatic updates will stay off.";
const LINUX_SWITCH_UNCONFIRMED = "Cotal couldn’t confirm whether automatic updates are on.";
for (const [label, from, to, answer, summary, saved, message] of [
  ["off to on", "off", "on", "known", LINUX_AVAILABLE, true, ""],
  ["on to off", "on", "off", "known", LINUX_AVAILABLE_OFF, true, ""],
  ["off to on, answered with a malformed answer (control)", "off", "on", "malformed", LINUX_AVAILABLE_OFF, false, LINUX_SWITCH_UNCONFIRMED],
  ["off to on, answered with an unknown policy", "off", "on", "unknown", LINUX_AVAILABLE_OFF, false, LINUX_SWITCH_UNCONFIRMED],
  ["off to on, answered off", "off", "on", "opposite", LINUX_AVAILABLE_OFF, false, LINUX_SWITCH_UNCONFIRMED],
] as const) {
  test(`the Linux update summary follows the automatic-updates switch: ${label}`, async () => {
    // The stand-in updater keeps one policy: the view it returns and the policy answer both carry it, as the native side does.
    let policy: "on" | "off" = from;
    const options: NonNullable<Parameters<typeof app>[0]> = {
      installed: true, connected: true, platform: "linux", appUpdate: { phase: "available", version: "0.214.1", policy },
      serviceControl: (r: Request) => {
        if (r.op !== "update-policy") return undefined;
        if (r.auto !== undefined) {
          if (answer === "malformed") return {};
          if (answer === "unknown") return { v: 1, policy: "unknown", schedule: "scheduled", notify: true };
          if (answer === "opposite") return { v: 1, policy, schedule: "scheduled", notify: true };
          policy = r.auto ? "on" : "off";
          options.appUpdate = { phase: "available", version: "0.214.1", policy };
        }
        return { v: 1, policy, schedule: "scheduled", notify: true };
      },
    };
    const a = await app(options);
    try {
      await a.emit("desktop-open-settings"); await settle();
      assert.equal(a.node("settings-update-summary").textContent, from === "off" ? LINUX_AVAILABLE_OFF : LINUX_AVAILABLE, "the summary before the switch");
      // Every text the announcer is given after the switch, so a later announcement cannot hide this one.
      const announced: string[] = [];
      new a.dom.window.MutationObserver(() => announced.push(a.node("announcer").textContent ?? ""))
        .observe(a.node("announcer"), { childList: true, characterData: true, subtree: true });
      const checks = a.checkArgs.filter(call => call.manual === true).length, viewReads = a.checkArgs.filter(call => call.manual === false).length;
      const applies = a.applyArgs.length;
      a.node<HTMLInputElement>("update-preference").checked = to === "on";
      a.node("update-preference").dispatchEvent(new a.dom.window.Event("change")); await settle();
      assert.deepEqual(JSON.parse(JSON.stringify(a.calls.filter(call => call.op === "update-policy" && call.auto !== undefined).at(-1))), { op: "update-policy", auto: to === "on" });
      assert.equal(a.node("settings-update-summary").textContent, summary);
      assert.equal(a.node("settings-message").textContent, message, "the settings message after the switch");
      assert.equal(announced.includes("Update preference saved."), saved, "whether the preference was announced as saved");
      assert.equal(a.checkArgs.filter(call => call.manual === true).length - checks, 0, "no check is started");
      assert.equal(a.checkArgs.filter(call => call.manual === false).length - viewReads, 0, "no view is read after the switch");
      assert.equal(a.applyArgs.length - applies, 0, "nothing is installed");
    } finally { a.dom.window.close(); }
  });
}

// A read that began before a confirmed switch is older than it. Predictions, with off before the switch and on after it:
//  - an automatic check held in flight across the switch, then answered with the view it read before (off, and 0.214.2
//    available): the summary reads "Cotal 0.214.2 is available." and the switch stays on; the view's version is taken and
//    its policy is not;
//  - the policy read Settings starts when it opens, held across the switch and answered off: the summary stays "Cotal 0.214.1
//    is available." and the switch stays on;
//  - control: an automatic check that starts after the switch and reads off, as after a change made outside the window:
//    the summary reads "Cotal 0.214.1 is available. Updating now requires administrator approval. Automatic updates will stay
//    off." and the switch is off;
//  - every row: 0 checks the person started and 0 installs.
async function linuxPolicyRig(hold: { read?: boolean } = {}) {
  // The stand-in updater's own policy, changed by a confirmed switch or from outside the window. A held read answers the word it
  // read when it started.
  const updater = { policy: "off" as "on" | "off" };
  let release: (() => void) | undefined;
  const answer = () => ({ v: 1, policy: updater.policy, schedule: "scheduled", notify: true });
  const options: NonNullable<Parameters<typeof app>[0]> = {
    installed: true, connected: true, platform: "linux", appUpdate: { phase: "available", version: "0.214.1", policy: "off" },
    serviceControl: (r: Request) => {
      if (r.op !== "update-policy") return undefined;
      if (r.auto !== undefined) { updater.policy = r.auto ? "on" : "off"; return answer(); }
      if (!hold.read) return answer();
      hold.read = false;
      const read = answer();
      return new Promise<Record<string, unknown>>(resolve => { release = () => resolve(read); });
    },
  };
  const a = await app(options);
  const flip = async (on: boolean) => {
    a.node<HTMLInputElement>("update-preference").checked = on;
    a.node("update-preference").dispatchEvent(new a.dom.window.Event("change")); await settle();
  };
  const finishRead = async () => { assert.ok(release, "a policy read is held"); release(); await settle(); };
  const manualChecks = () => a.checkArgs.filter(call => call.manual === true).length;
  return { a, options, updater, flip, finishRead, manualChecks };
}

test("the Linux update summary keeps a confirmed switch when a check that began before it answers after it", async () => {
  const { a, options, flip, manualChecks } = await linuxPolicyRig();
  try {
    await a.emit("desktop-open-settings"); await settle();
    assert.equal(a.node("settings-update-summary").textContent, LINUX_AVAILABLE_OFF, "the summary before the switch");
    const checks = manualChecks(), applies = a.applyArgs.length;
    a.pauseAutomaticCheck();
    options.appUpdate = { phase: "available", version: "0.214.2", policy: "off" };
    a.advance(3_600_000); await a.tick();
    await flip(true);
    assert.equal(a.node("settings-update-summary").textContent, LINUX_AVAILABLE, "the confirmed switch while the check is in flight");
    await a.finishAutomaticCheck();
    assert.equal(a.node("settings-update-summary").textContent, "Cotal 0.214.2 is available.");
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, true, "the switch stays on");
    assert.equal(manualChecks() - checks, 0, "no check is started by the person");
    assert.equal(a.applyArgs.length - applies, 0, "nothing is installed");
  } finally { a.dom.window.close(); }
});

test("the Linux update summary keeps a confirmed switch when the policy read Settings started before it answers after it", async () => {
  const hold = { read: false };
  const { a, flip, finishRead, manualChecks } = await linuxPolicyRig(hold);
  try {
    const checks = manualChecks(), applies = a.applyArgs.length;
    hold.read = true;
    await a.emit("desktop-open-settings"); await settle();
    assert.equal(hold.read, false, "the read Settings starts is the one held");
    await flip(true);
    await finishRead();
    assert.equal(a.node("settings-update-summary").textContent, LINUX_AVAILABLE);
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, true, "the switch stays on");
    assert.equal(manualChecks() - checks, 0, "no check is started by the person");
    assert.equal(a.applyArgs.length - applies, 0, "nothing is installed");
  } finally { a.dom.window.close(); }
});

test("the Linux update summary takes a policy read by a check that starts after the switch (control)", async () => {
  const { a, options, updater, flip, manualChecks } = await linuxPolicyRig();
  try {
    await a.emit("desktop-open-settings"); await settle();
    const checks = manualChecks(), applies = a.applyArgs.length;
    await flip(true);
    assert.equal(a.node("settings-update-summary").textContent, LINUX_AVAILABLE, "the confirmed switch");
    updater.policy = "off";
    options.appUpdate = { phase: "available", version: "0.214.1", policy: "off" };
    a.advance(3_600_000); await a.tick();
    assert.equal(a.node("settings-update-summary").textContent, LINUX_AVAILABLE_OFF);
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, false, "the switch follows the change made outside the window");
    assert.equal(manualChecks() - checks, 0, "no check is started by the person");
    assert.equal(a.applyArgs.length - applies, 0, "nothing is installed");
  } finally { a.dom.window.close(); }
});

test("desktop auto off reports the manifest version and does not download", async () => {
  const a = await app({ installed: true, connected: true, autoUpdates: false, appUpdate: { phase: "available", version: "0.165.0" } });
  try {
    await a.emit("desktop-open-settings");
    assert.match(a.node("settings-update-summary").textContent!, /0\.165\.0.*Automatic updates are off/);
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, false);
    assert.ok(!a.nativeCalls.includes("app_update_download"));
    a.node<HTMLInputElement>("update-preference").checked = true;
    a.node("update-preference").dispatchEvent(new a.dom.window.Event("change")); await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(a.calls.filter(call => call.op === "update-policy").at(-1))), { op: "update-policy", auto: true });
    assert.equal(a.node<HTMLInputElement>("update-preference").checked, true);
    assert.ok(!a.calls.some(call => call.op === "update-settings"), "daemon eligibility is not the preference");
  } finally { a.dom.window.close(); }
});

test("normal publication gap stays in Settings and does not advertise registry latest", async () => {
  const a = await app({ installed: true, connected: true, registryLatest: "0.166.0", appUpdate: { phase: "preparing" } });
  try {
    assert.equal(a.node("update-banner").hidden, true);
    await a.emit("desktop-open-settings");
    assert.equal(a.node("settings-update-summary").textContent, "The newest release is still being prepared.");
    assert.equal(a.node("settings-download-row").hidden, true);
    assert.ok(!a.nativeCalls.includes("app_update_download"));
  } finally { a.dom.window.close(); }
});

test("Settings timestamps the desktop manifest check, not an absent registry check", async () => {
  const a = await app({ installed: true, connected: true, appUpdate: { phase: "current", checkedAt: Date.now() } });
  try {
    await a.emit("desktop-open-settings");
    assert.match(a.node("settings-last-check").textContent!, /Last checked today/);
    assert.ok(!a.node("settings-last-check").textContent!.includes("Not checked yet"));
  } finally { a.dom.window.close(); }
});

test("interrupted setup shows installer recovery without offering Start service", async () => {
  const a = await app({ installed: true, interrupted: true });
  try {
    assert.equal(a.node("connection-title").textContent, "Setup was interrupted");
    assert.equal(a.node("connection-description").textContent, "This copy of Cotal did not finish installing. Download the installer and run it again.");
    assert.equal(a.node("recover").textContent, "Download installer");
    assert.deepEqual([...a.doc.querySelectorAll("#recovery-panel :is(button, a)")].map(item => item.id), ["recover"]);
    await a.click("recover");
    assert.deepEqual(a.urls, ["https://github.com/Cotal-AI/Cotal/releases/latest"], "one press opens the installer page once");
    assert.equal(a.calls.some(call => call.op === "install"), false);
  } finally { a.dom.window.close(); }
});

test("interrupted about shows truthful unavailable computer details", async () => {
  const a = await app({ interruptedAbout: true });
  try {
    assert.equal(a.node("connection-title").textContent, "Setup was interrupted");
    assert.equal(a.node("machine-details").textContent, "Computer information is unavailable while setup is incomplete.");
    assert.ok(!/undefined|NaN/.test(a.doc.body.textContent ?? ""));
    assert.equal(a.calls.some(call => call.op === "install" || call.op === "status"), false);
  } finally { a.dom.window.close(); }
});

test("Windows stopped setup has Install again in Settings before an update check", async () => {
  const a = await app({ installed: true, platform: "win32", interruptedAbout: true, finishedStoppedUpdate: "0.200.1", appUpdate: { phase: "idle" },
    appReceipt: { schema: 1, from: "0.200.0", target: "0.200.1", phase: "failed", reopen: true, reason: "Setup code 25: Raw installer text" } });
  try {
    assert.equal(a.node("recover").textContent, "Install again");
    await a.click("view-settings");
    assert.equal(a.node("restart-update").hidden, false);
    assert.equal(a.node("restart-update").textContent, "Install again");
    assert.equal(a.node("settings-last-check").hidden, true);
  } finally { a.dom.window.close(); }
});

for (const reason of ["Setup result is invalid JSON: raw diagnostic", "The installer did not report a result for 0.200.1", "Setup code 21: node.exe PID 1234", "Setup code 24: node.exe PID 1234"]) test(`Windows Settings keeps ${reason.split(":")[0]} in Details only`, async () => {
  const a = await app({ installed: true, platform: "win32", appVersion: "0.200.0", appUpdate: { phase: "available", version: "0.200.1" },
    appReceipt: { schema: 1, from: "0.200.0", target: "0.200.1", phase: "failed", reopen: true, reason } });
  try {
    await a.click("view-settings");
    assert.equal(a.node("settings-update-summary").textContent?.includes(reason), false);
    assert.match(a.node("settings-update-summary").textContent ?? "", /^Cotal 0\.200\.1 (couldn't finish installing|wasn't installed)/);
    assert.equal(a.node("update-result-detail").textContent, reason);
    assert.equal(a.node<HTMLDetailsElement>("update-result-details").open, false);
    a.options.appUpdate = { phase: "current" };
    await a.click("check-updates");
    assert.equal(a.node("update-result-details").hidden, true);
    assert.equal(a.node("update-result-detail").textContent, "");
  } finally { a.dom.window.close(); }
});

test("Settings hides Release notes while the app's version is unknown", async () => {
  const a = await app({ interruptedAbout: true });
  try {
    await a.emit("desktop-open-settings");
    assert.match(a.node("settings-versions").textContent!, /^App Unavailable/);
    assert.equal(a.node("release-notes").hidden, true);
  } finally { a.dom.window.close(); }
});

test("interrupted setup shows the native app version and opens its release notes", async () => {
  const a = await app({ interruptedAbout: true, platform: "win32", appVersion: "0.164.7" });
  try {
    await a.emit("desktop-open-settings");
    assert.equal(a.node("settings-versions").textContent, "App 0.164.7 · Service Unavailable");
    assert.equal(a.node("connection-title").textContent, "Setup was interrupted");
    assert.equal(a.node("machine-details").textContent, "Computer information is unavailable while setup is incomplete.");
    assert.equal(a.node("release-notes").hidden, false);
    assert.equal(a.calls.filter(r => r.op === "update-latest" || r.op === "update-policy").length, 0);
    await a.click("release-notes");
    assert.deepEqual(a.urls, ["https://github.com/Cotal-AI/Cotal/releases/tag/v0.164.7"]);
  } finally { a.dom.window.close(); }
});

test("Settings opens the release page of the app's own version", async () => {
  const a = await app({ installed: true, connected: true, appVersion: "0.164.7" });
  try {
    await a.emit("desktop-open-settings");
    assert.equal(a.node("release-notes").hidden, false);
    await a.click("release-notes");
    assert.equal(a.urls.at(-1), "https://github.com/Cotal-AI/Cotal/releases/tag/v0.164.7");
  } finally { a.dom.window.close(); }
});

// A window opened while setup still runs: the same refusal of every request, but an update in progress.
test("a window opened during a running setup says the update is in progress, not interrupted", async () => {
  const a = await app({ runningAbout: true });
  try {
    assert.equal(a.node("connection-title").textContent, "Cotal is updating");
    assert.equal(a.node("connection-description").textContent, "Installing Cotal…", "the step line, with no sentence about agents");
    assert.doesNotMatch(a.doc.body.textContent ?? "", /Setup was interrupted/);
    assert.equal(a.node("recovery-panel").hidden, true);
    assert.equal(a.node("machine-details").textContent, "Computer information is unavailable while setup is incomplete.");
    assert.equal(a.calls.some(call => call.op === "install" || call.op === "status"), false);
  } finally { a.dom.window.close(); }
});

test("a window opened during a running setup offers no retry, download or second apply", async () => {
  const a = await app({ runningAbout: true });
  try {
    assert.equal(a.node("applied-update-retry").hidden, true);
    assert.equal(a.node("settings-download-row").hidden, true);
    assert.equal(a.node("recovery-panel").hidden, true);
    assert.equal(a.node("notice").textContent, "");
    assert.equal(a.calls.some(call => call.op === "install" || call.op === "status"), false);
  } finally { a.dom.window.close(); }
});

// A window opened while a Windows setup still runs, then setup ends. The window is told nothing: it learns only
// through what it already does (its own tick, being shown, focus), never from a relaunch, and it ends where a
// window opened after the same setup is. The update result is deferred while the setup mutex is held or cannot be
// told apart from held, deferred is not "no result", and the result is taken once, after setup ended, and never
// again on focus, a tick or an update check. Outcomes: success, code 23 (the new service did not answer), code 25
// (stopped partway: the previous app, the same update still offered) with its once-only automatic finish used
// and unused, and a setup that ends with no result at all.
const earlyTarget = "0.199.0";
const installedReceipt = { schema: 1, from: "0.198.0", target: earlyTarget, phase: "installed", reopen: true } as AppUpdateReceipt;
const setupEnds = {
  "success": { installed: true, connected: true, appVersion: earlyTarget, agentsRead: true, statusError: false, interrupted: false, interruptedAbout: false,
    appUpdate: { phase: "current" } as AppUpdate, appReceipt: installedReceipt },
  "code 23": { installed: true, connected: false, appVersion: earlyTarget, statusError: "NOT_RUNNING", interrupted: false, interruptedAbout: false,
    appUpdate: { phase: "current" } as AppUpdate, appReceipt: { ...installedReceipt, code: 23, outcome: "started-unconfirmed" } as AppUpdateReceipt },
  "code 25, finish used": { installed: true, connected: true, appVersion: "0.198.0", agentsRead: true, statusError: false, interrupted: true, interruptedAbout: true,
    appUpdate: { phase: "available", version: earlyTarget } as AppUpdate,
    appReceipt: { schema: 1, from: "0.198.0", target: earlyTarget, phase: "failed", reopen: true, code: 25,
      reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." } as AppUpdateReceipt },
  "code 25, finish unused": { installed: true, connected: true, appVersion: "0.198.0", agentsRead: true, statusError: false, interrupted: true, interruptedAbout: true,
    appUpdate: { phase: "available", version: earlyTarget } as AppUpdate,
    appReceipt: { schema: 1, from: "0.198.0", target: earlyTarget, phase: "failed", reopen: true, code: 25,
      reason: "Setup code 25: Setup could not replace a file and stopped partway. Run the installer again to finish." } as AppUpdateReceipt },
  "no result": { installed: true, connected: true, appVersion: earlyTarget, agentsRead: true, statusError: false, interrupted: false, interruptedAbout: false,
    appUpdate: { phase: "current" } as AppUpdate, appReceipt: undefined },
} as const;
type SetupEnd = keyof typeof setupEnds;
const finishUsed = (end: SetupEnd) => end === "code 25, finish unused" ? undefined : earlyTarget;
// Mutex held and handover phase ready: the copy is done and the bridge answers, the service is not started yet and
// no result is written (service-update.mjs:333-346).
const readyHeld = { installed: true, connected: false, appVersion: earlyTarget, statusError: "NOT_RUNNING", interrupted: false, interruptedAbout: false,
  appUpdate: { phase: "current" } as AppUpdate, appReceipt: undefined };
const ended = { phase: "ended", mutex: "released" } as const;
type SetupApp = Awaited<ReturnType<typeof app>>;
const seen = (a: SetupApp) => ({
  title: a.node("connection-title").textContent,
  description: a.node("connection-description").textContent,
  applied: a.node("applied-update").hidden ? null : a.node("applied-update").textContent,
  recover: a.node("recovery-panel").hidden ? null : a.node("recover").textContent,
  version: a.node("version").textContent,
  machine: a.node("machine-details").textContent,
  storedFinish: a.dom.window.localStorage.getItem("finished-stopped-update"),
});
// The window's own ways of learning: its tick with no new status frame, being shown, focus from the tray.
const ownTicks = async (a: SetupApp) => {
  for (let i = 0; i < 3; i++) { a.advance(60_000); await a.quietTick(); }
};
const shownAndFocused = async (a: SetupApp) => {
  await a.emit("desktop-shown"); await a.emit("desktop-tray-open");
  a.advance(60_000); await a.tick();
};
// Only a window that opens after setup ended keeps the existing start-up finish for code 25 (main.ts:2710-2712). A
// window that was already open and learns the result late makes no apply by itself: it offers Install again.
// [Owner expectation, held apart for Core and Access: no unsolicited dispatch from a surviving window.]
const startedNothing = (a: SetupApp, end?: SetupEnd, openedAfterSetup = false) => {
  const automatic = openedAfterSetup && end === "code 25, finish unused" ? [{ explicit: true }] : [];
  assert.deepEqual(a.applyArgs, automatic, "no apply of the window's own, beyond the start-up finish of a window opened after setup");
  assert.equal(a.calls.some(call => call.op === "setup" || call.op === "install"), false, "no setup or install request");
  assert.deepEqual(a.urls, [], "no installer opened");
};
const fresh = async (end: SetupEnd, legacyStartup = false) => {
  const a = await app({ platform: "win32", finishedStoppedUpdate: finishUsed(end), setup: ended, legacyStartup, ...setupEnds[end] });
  if (setupEnds[end].connected) a.connect();
  await shownAndFocused(a); await ownTicks(a);
  return a;
};
const expectedAfter = async (end: SetupEnd) => {
  const a = await fresh(end, true);
  try { return { view: seen(a), applies: [...a.applyArgs] }; } finally { a.dom.window.close(); }
};
type AppOptions = NonNullable<Parameters<typeof app>[0]>;
const early = (setup: AppOptions["setup"], end: SetupEnd, state: Partial<AppOptions> = {}) =>
  app({ platform: "win32", finishedStoppedUpdate: finishUsed(end), installed: true, appUpdate: setupEnds[end].appUpdate, setup, ...state });
const endAndLearn = async (a: SetupApp, end: SetupEnd) => {
  a.moveSetup(ended, setupEnds[end]);
  await ownTicks(a);
};
const noSecondTake = async (a: SetupApp) => {
  await shownAndFocused(a); await ownTicks(a);
  await a.emit("desktop-open-settings");
  if (!a.node("check-updates").hidden) await a.click("check-updates");
  // A settled window keeps asking on its existing tick, so that it can see a later setup; asking again is not taking
  // again, and the same attempt is not acted on twice.
  const applied = seen(a).applied, applies = a.applyArgs.length;
  const abouts = () => a.calls.filter(call => call.op === "about").length;
  const aboutsBefore = abouts();
  await ownTicks(a);
  assert.equal(a.receiptReads.taken, 1, "the result is taken once");
  assert.equal(seen(a).applied, applied, "the same attempt is not presented again");
  assert.equal(a.applyArgs.length, applies, "and not applied again: no second automatic finish");
  // The repeated ask is cheap: it reads the result answer only, and does not read about or ownership again each tick.
  assert.equal(abouts(), aboutsBefore, "no about or ownership request per tick once settled");
};

// A window opened after setup ended, under today's bare start-up answer (legacy, labelled: these are the controls
// of today's reader) and under the agreed start-up envelope { attempt, taken: "startup", result } (the contract the
// product must meet). Only a start-up result keeps the start-up finish for code 25.
// GREEN ON TODAY'S READER FOR THE WRONG REASON, measured (ogw30): the start-up envelope with no result. Today's reader
// stores the envelope object as a receipt, and the first update check reading "current" drops it because its target is
// not the app's version (main.ts:418), so the window shows no result row, which is also what the contract asks. It turns
// red if a reader renders the envelope as a receipt before a check answers, or keeps a result row for a null result.
for (const legacy of [true, false]) for (const end of Object.keys(setupEnds) as SetupEnd[]) {
  test(`${legacy ? "control (today's bare start-up answer)" : "start-up envelope"}: a window opened after setup ended (${end}) takes the result once and shows it`, async () => {
    const a = await fresh(end, legacy);
    try {
      assert.deepEqual({ deferred: a.receiptReads.deferred, taken: a.receiptReads.taken }, { deferred: 0, taken: 1 });
      if (end === "success") assert.match(seen(a).applied ?? "", /0\.199\.0/);
      if (end === "no result") assert.equal(seen(a).applied, null, "no result shows no result row");
      if (end === "code 23") assert.equal(seen(a).recover, "Repair");
      if (end === "code 25, finish used") assert.equal(seen(a).recover, "Install again");
      // Unused, the window finishes the update once by itself, and the card shows that update installing.
      if (end === "code 25, finish unused") assert.equal(a.node("connection-title").textContent, "Cotal is updating");
      startedNothing(a, end, true);
      await noSecondTake(a);
    } finally { a.dom.window.close(); }
  });
}

// Opened while setup runs (every request refused as setup running, the result deferred), then setup ends.
for (const end of Object.keys(setupEnds) as SetupEnd[]) {
  test(`a window opened while setup runs ends where one opened after it is (${end})`, async () => {
    // A late code 25 is shown as a window opened after setup shows it before any finish: Install again, the once
    // key untouched, nothing applied by itself.
    const expected = end === "code 25, finish unused"
      ? await expectedAfter("code 25, finish used").then(({ view }) => ({ view: { ...view, storedFinish: null }, applies: [] as { explicit?: boolean }[] }))
      : await expectedAfter(end);
    const a = await early({ phase: "running", mutex: "held" }, end);
    try {
      assert.equal(a.node("connection-title").textContent, "Cotal is updating", "opened while setup runs");
      await ownTicks(a);
      assert.equal(a.receiptReads.taken, 0, "nothing is taken while setup runs");
      const before = a.calls.length;
      await endAndLearn(a, end);
      await shownAndFocused(a);
      assert.deepEqual(seen(a), expected.view);
      assert.deepEqual(a.applyArgs, expected.applies);
      startedNothing(a, end);
      if (!end.startsWith("code 25")) {
        assert.ok(a.calls.slice(before).some(call => call.op === "about" && !(call as { ownership?: boolean }).ownership), "about is read again once the bridge answers");
        assert.ok(a.calls.slice(before).some(call => call.op === "about" && (call as { ownership?: boolean }).ownership), "ownership is read once the bridge answers");
      }
      await noSecondTake(a);
      if (end.startsWith("code 25")) {
        await a.click("recover");
        assert.equal(a.applyArgs.length, expected.applies.length + 1, "one press, one apply");
        assert.deepEqual(a.urls, []);
      }
    } finally { a.dom.window.close(); }
  });
}

// The handover says ready (so the bridge answers and nothing reads as interrupted) while the setup mutex is still
// held and no result is written; then the mutex goes with no new status frame, so only the window's tick can learn it.
for (const end of ["success", "code 23"] as const) {
  test(`opened while setup runs, through ready with the mutex held, released with no new status frame (${end})`, async () => {
    const expected = await expectedAfter(end);
    const a = await early({ phase: "running", mutex: "held" }, end);
    try {
      a.moveSetup({ phase: "ready", mutex: "held" }, readyHeld);
      await ownTicks(a); await shownAndFocused(a);
      assert.equal(a.receiptReads.taken, 0, "ready with the mutex held is not the end of setup");
      assert.ok(a.receiptReads.deferred > 0);
      if (end === "success") a.connect();
      a.moveSetup(ended, setupEnds[end]);
      await ownTicks(a);
      assert.deepEqual(seen(a), expected.view);
      startedNothing(a, end);
      await noSecondTake(a);
    } finally { a.dom.window.close(); }
  });
}

test("opened after ready with the mutex still held, then released with no new status frame", async () => {
  const expected = await expectedAfter("success");
  const a = await early({ phase: "ready", mutex: "held" }, "success", readyHeld);
  try {
    await ownTicks(a);
    assert.equal(a.receiptReads.taken, 0, "the about answered, but setup has not ended");
    a.connect();
    a.moveSetup(ended, setupEnds.success);
    await ownTicks(a);
    assert.deepEqual(seen(a), expected.view);
    startedNothing(a, "success");
    await noSecondTake(a);
  } finally { a.dom.window.close(); }
});

// Never seeing SETUP_RUNNING: the window opens after the handover is ready, with a successful about, a valid
// version and a live pushed status, while the mutex is still held and no result is written. And the same from a
// window opened during the copy, whose version is missing until the bridge answers. After the release no new
// status frame is needed: the tick learns it even while the push watch is active.
const readyLive = { installed: true, connected: true, appVersion: earlyTarget, agentsRead: true, statusError: false, interrupted: false, interruptedAbout: false,
  appUpdate: { phase: "current" } as AppUpdate, appReceipt: undefined };
for (const opened of ["after ready", "during the copy"] as const) {
  test(`opened ${opened} with a live pushed status, released with no new status frame, shows the success`, async () => {
    const expected = await expectedAfter("success");
    const a = await early(opened === "after ready" ? { phase: "ready", mutex: "held" } : { phase: "running", mutex: "held" }, "success",
      opened === "after ready" ? readyLive : {});
    try {
      if (opened === "during the copy") { a.moveSetup({ phase: "ready", mutex: "held" }, readyLive); await ownTicks(a); }
      assert.ok(a.calls.some(call => call.op === "status-watch"), "the push watch is live before the release");
      assert.equal(a.receiptReads.taken, 0, "nothing is taken while the mutex is held");
      a.moveSetup(ended, setupEnds.success);
      await ownTicks(a); await shownAndFocused(a); await a.push();
      assert.deepEqual(seen(a), expected.view);
      startedNothing(a, "success");
      await noSecondTake(a);
    } finally { a.dom.window.close(); }
  });
}

// Zero deferral: about is refused as setup running at start-up, setup ends before the window's first request for the
// result, and that first read is already the final result while the version is still unknown. The version is
// recovered from the bridge and the result is not fetched a second time.
for (const end of ["success", "code 23"] as const) {
  test(`setup ends between the refused about and the first result read (${end}): version recovered, no second fetch`, async () => {
    const expected = await expectedAfter(end);
    const a = await early({ phase: "running", mutex: "held" }, end, { setupEndsAtFirstRead: setupEnds[end] });
    try {
      assert.equal(a.receiptReads.taken, 1, "the first read is the final result");
      await ownTicks(a); await shownAndFocused(a);
      assert.deepEqual(seen(a), expected.view);
      startedNothing(a, end);
      await noSecondTake(a);
    } finally { a.dom.window.close(); }
  });
}

// The app took an older success at start-up (updater.rs:142 ran before this setup's mutex existed), then about is
// refused as setup running, so the version is missing. The window says the update is installing and offers no
// installer beside it (main.ts:552 reads a missing version as a mismatch).
// An older success the app took at start-up, before this setup's mutex existed, then about refused as setup running.
// Kept twice: under today's bare reply (the regression the desktop review measured: Download installer beside
// Installing Cotal, a red of today's reader) and under the start-up envelope of the agreed contract.
// GREEN ON TODAY'S READER FOR THE WRONG REASON, measured (ogw30) and by the desktop review: under the envelope, today's
// reader stores an object with no phase, so main.ts:552 never reads it as an installed result on another version and
// offers no Download installer. It turns red if a reader unwraps the envelope's result while setup runs and treats a
// missing version as a mismatch; the bare-reply arm above is the one that is red on today's reader.
for (const legacyStartup of [true, false]) test(`an older success taken at start-up shows no Download installer beside Installing Cotal while setup runs (${legacyStartup ? "today's bare reply" : "start-up envelope"})`, async () => {
  const a = await early({ phase: "running", mutex: "held" }, "success",
    // The updater has not answered a check yet (the shipped setup-running fixture's "idle"); a check that reads current
    // would drop the older result by itself (main.ts:418) and hide what the window shows before it.
    { legacyStartup, loadedReceipt: { schema: 1, from: "0.197.0", target: "0.198.0", phase: "installed", reopen: true } as AppUpdateReceipt, appUpdate: { phase: "idle" } as AppUpdate });
  try {
    await ownTicks(a);
    assert.equal(a.receiptReads.loaded, 1);
    assert.equal(a.node("connection-description").textContent, "Installing Cotal…");
    const retry = a.node("applied-update-retry");
    assert.ok(retry.hidden || retry.textContent !== "Download installer", "no Download installer while setup runs");
    startedNothing(a);
  } finally { a.dom.window.close(); }
});

// Delivery of the result after setup ended. The native side takes the record from disk once and keeps the outcome
// for the same attempt; an ask whose delivery was lost gets the same outcome again, and nothing is taken twice. A
// record that cannot be read is a final answer of its own, not a lost delivery.
const endedEarly = async (end: SetupEnd, state: Partial<AppOptions> = {}) => {
  const a = await early({ phase: "running", mutex: "held" }, end, state);
  await ownTicks(a);
  a.moveSetup(ended, setupEnds[end]);
  return a;
};
for (const when of ["before-take", "after-take"] as const) {
  test(`a delivery of the result that is lost ${when === "before-take" ? "before the take" : "after the take"} is asked again and shows the same result`, async () => {
    const expected = await expectedAfter("success");
    const a = await endedEarly("success", { deliveryFailures: { count: 1, when } });
    try {
      await ownTicks(a); await shownAndFocused(a);
      assert.equal(a.receiptReads.failed, 1, "one ask was rejected");
      assert.equal(a.receiptReads.taken, 1, "the record is taken from disk once");
      // The window keeps asking on its tick, so the kept answer comes back again; it is presented once. One
      // presentation reads the service record once, and the row and card stay as they were through further polling.
      assert.ok(a.receiptReads.delivered >= 2, `the same attempt was answered again (${a.receiptReads.delivered} answers)`);
      assert.equal(a.receiptReads.serviceRecord, 1, "one presentation");
      assert.deepEqual(seen(a), expected.view);
      for (let i = 0; i < 3; i++) { a.advance(60_000); await a.quietTick(); }
      assert.equal(a.receiptReads.serviceRecord, 1, "still one presentation after more polling");
      assert.deepEqual(seen(a), expected.view, "the row and card are unchanged by more polling");
      startedNothing(a, "success");
      await noSecondTake(a);
    } finally { a.dom.window.close(); }
  });
}

test("an update check that reads current between the take and the delivery does not turn the result into none", async () => {
  const expected = await expectedAfter("success");
  const a = await endedEarly("success", { deliveryFailures: { count: 1, when: "after-take" } });
  try {
    a.advance(60_000); await a.quietTick();
    assert.equal(a.receiptReads.taken, 1);
    await a.emit("desktop-open-settings");
    await a.click("check-updates");
    await a.emit("desktop-open-settings");
    await ownTicks(a); await shownAndFocused(a);
    assert.deepEqual(seen(a), expected.view);
    await noSecondTake(a);
  } finally { a.dom.window.close(); }
});

test("an update check that reads current while the result is deferred does not make it none", async () => {
  const expected = await expectedAfter("success");
  const a = await early({ phase: "ready", mutex: "held" }, "success", readyLive);
  try {
    await ownTicks(a);
    await a.emit("desktop-open-settings");
    await a.click("check-updates");
    assert.equal(a.receiptReads.taken, 0);
    a.moveSetup(ended, setupEnds.success);
    await ownTicks(a); await shownAndFocused(a);
    assert.deepEqual(seen(a), expected.view);
    await noSecondTake(a);
  } finally { a.dom.window.close(); }
});

test("a result record that cannot be read is a final answer: the window says so, leaves Installing, and asks once", async () => {
  const a = await endedEarly("success", { unreadableResult: true });
  try {
    await ownTicks(a); await shownAndFocused(a);
    assert.match(a.doc.body.textContent ?? "", /Cotal couldn't read the update result\./);
    assert.notEqual(a.node("connection-title").textContent, "Cotal is updating");
    assert.doesNotMatch(a.doc.body.textContent ?? "", /Updated to Cotal/);
    assert.equal(a.receiptReads.taken, 1);
    startedNothing(a);
    await noSecondTake(a);
  } finally { a.dom.window.close(); }
});

test("a delivery that keeps failing is not setup running: the window leaves Installing, shows no success and starts nothing", async () => {
  const a = await endedEarly("success", { deliveryFailures: { count: Number.POSITIVE_INFINITY, when: "after-take" } });
  try {
    for (let i = 0; i < 5; i++) { a.advance(60_000); await a.quietTick(); }
    await shownAndFocused(a);
    assert.ok(a.receiptReads.failed >= 3);
    assert.equal(a.receiptReads.taken, 1, "never taken twice");
    assert.notEqual(a.node("connection-title").textContent, "Cotal is updating", "no perpetual Installing");
    assert.match(a.doc.body.textContent ?? "", /Cotal couldn't read the update result\./);
    assert.doesNotMatch(a.doc.body.textContent ?? "", /Updated to Cotal/, "no success it was never told");
    startedNothing(a);
  } finally { a.dom.window.close(); }
});

// A late code 25: the surviving window gets the recoverable result and offers Install again, dispatching nothing by
// itself; a reload of that window neither shows the result again nor acts on it, and a newer install's window does
// not act on the old result.
for (const sessionStorageThrows of [false, true]) test(`late code 25 offers Install again with no dispatch of its own, and a reload of the window neither re-presents nor applies it${sessionStorageThrows ? " (session storage unavailable)" : ""}`, async () => {
  const a = await endedEarly("code 25, finish unused", { sessionStorageThrows });
  let kept: ReturnType<SetupApp["storage"]>;
  let attempt: string | undefined;
  try {
    await ownTicks(a); await shownAndFocused(a);
    assert.deepEqual({ taken: a.receiptReads.taken, delivered: a.receiptReads.delivered > 0 }, { taken: 1, delivered: true }, "the late result was taken and reached the window");
    assert.equal(seen(a).recover, "Install again");
    assert.deepEqual(a.applyArgs, [], "no unsolicited dispatch");
    kept = a.storage();
    attempt = a.retainedAttempt();
  } finally { a.dom.window.close(); }
  // The same app process: the native side still holds the outcome it took, under the same attempt.
  const reloaded = await app({ platform: "win32", installed: true, connected: true, agentsRead: true, appVersion: "0.198.0", interrupted: true, interruptedAbout: true,
    setup: ended, storageFrom: kept!, sessionStorageThrows, appUpdate: { phase: "available", version: earlyTarget } as AppUpdate,
    retainedOutcome: { result: setupEnds["code 25, finish unused"].appReceipt, taken: "late", attempt } });
  try {
    await ownTicks(reloaded); await shownAndFocused(reloaded);
    assert.ok(reloaded.receiptReads.delivered >= 1, "the reloaded window received the retained late outcome");
    assert.equal(reloaded.receiptReads.taken, 1, "and nothing was taken again");
    assert.deepEqual(reloaded.applyArgs, [], "a reload does not act on the result again: it was taken late");
    if (!sessionStorageThrows) {
      assert.equal(reloaded.receiptReads.serviceRecord, 0, "with storage intact the reload does not present the same attempt again");
      assert.doesNotMatch(reloaded.doc.body.textContent ?? "", /stopped partway through installing/, "and does not show it again");
    }
  } finally { reloaded.dom.window.close(); }
  const newer = await app({ platform: "win32", installed: true, connected: true, agentsRead: true, appVersion: "0.200.0",
    setup: ended, storageFrom: kept!, appUpdate: { phase: "current" } as AppUpdate });
  try {
    await ownTicks(newer); await shownAndFocused(newer);
    assert.deepEqual(newer.applyArgs, [], "a newer install does not act on the old result");
    assert.doesNotMatch(newer.doc.body.textContent ?? "", /stopped partway through installing|0\.199\.0/);
  } finally { newer.dom.window.close(); }
});

// A late code 25 over many ticks: no apply of the window's own; one press of Install again sends one apply, and when
// the updater refuses it, nothing follows it by itself.
test("late code 25: no apply over many ticks, one press sends one, and a refused press is not followed by another", async () => {
  const a = await endedEarly("code 25, finish unused", { applyRefusedReason: "An app operation is still running." });
  try {
    for (let i = 0; i < 5; i++) { a.advance(60_000); await a.quietTick(); }
    await shownAndFocused(a);
    assert.deepEqual({ taken: a.receiptReads.taken, delivered: a.receiptReads.delivered > 0 }, { taken: 1, delivered: true }, "the late result was taken and reached the window");
    assert.deepEqual(a.applyArgs, [], "no unsolicited dispatch");
    assert.equal(seen(a).recover, "Install again");
    await a.click("recover");
    for (let i = 0; i < 5; i++) { a.advance(60_000); await a.quietTick(); }
    await shownAndFocused(a);
    assert.deepEqual(a.applyArgs, [{ explicit: true }], "one press, one apply, and nothing after a refusal");
  } finally { a.dom.window.close(); }
});

// Held and unknown are different answers. A setup that really runs is waited for however long it takes; only
// consecutive answers that cannot say (an unknown mutex, or a request that rejects) end the wait, after three of them,
// with the sentence and an action that asks for the result again. Unknown is never completion.
test("a setup that holds its mutex for many ticks is waited for, with no warning", async () => {
  const a = await early({ phase: "running", mutex: "held" }, "success");
  try {
    for (let i = 0; i < 10; i++) { a.advance(60_000); await a.quietTick(); }
    await shownAndFocused(a);
    assert.equal(a.node("connection-title").textContent, "Cotal is updating");
    assert.doesNotMatch(a.doc.body.textContent ?? "", /Cotal couldn't read the update result/);
    assert.ok(a.receiptReads.held >= 10, `the window asked on its own ticks and was told held each time (${a.receiptReads.held} held answers)`);
    assert.equal(a.receiptReads.unknown, 0);
    assert.equal(a.receiptReads.taken, 0);
  } finally { a.dom.window.close(); }
});

test("three unknown answers in a row show the sentence and an action that asks for the result again", async () => {
  const a = await early({ phase: "running", mutex: "held" }, "success");
  try {
    a.connect();
    a.moveSetup({ phase: "ended", mutex: "unknown" }, setupEnds.success);
    // Count answers, not ticks: tick until two unknown answers have reached the window, at most ten ticks.
    for (let i = 0; i < 10 && a.receiptReads.unknown < 2; i++) { a.advance(60_000); await a.quietTick(); }
    assert.equal(a.receiptReads.unknown, 2, "two unknown answers reached the window");
    assert.doesNotMatch(a.doc.body.textContent ?? "", /Cotal couldn't read the update result/, "not after two");
    a.advance(60_000); await a.quietTick();
    assert.equal(a.receiptReads.unknown, 3, "the third unknown answer reached the window");
    assert.match(a.doc.body.textContent ?? "", /Cotal couldn't read the update result\./);
    assert.notEqual(a.node("connection-title").textContent, "Cotal is updating");
    assert.doesNotMatch(a.doc.body.textContent ?? "", /Updated to Cotal/);
    assert.equal(a.node("recovery-panel").hidden, false, "an action is offered");
    assert.equal(a.node("recover").textContent, "Check again");
    a.moveSetup(ended, setupEnds.success);
    const checks = a.checkArgs.length, calls = a.calls.length, applies = a.applyArgs.length;
    a.holdNextResultRead();
    a.node<HTMLButtonElement>("recover").click(); await settle();
    // One observation: it says so at once and cannot be pressed again while it runs.
    assert.equal(a.node("recover").textContent, "Checking the update result…");
    assert.equal(a.node<HTMLButtonElement>("recover").disabled, true);
    await a.finishResultRead();
    assert.equal(a.receiptReads.taken, 1, "the action read the result");
    assert.equal(a.checkArgs.length, checks, "it does not check for updates");
    assert.equal(a.calls.slice(calls).some(call => ["install", "setup", "start"].includes(call.op)), false, "it starts nothing");
    assert.equal(a.applyArgs.length, applies, "it applies nothing and runs no finish");
    assert.match(seen(a).applied ?? "", /0\.199\.0/);
    startedNothing(a);
  } finally { a.dom.window.close(); }
});

// A setup that starts again after the result was taken: the window goes back to waiting, and that setup's end is a
// new attempt, presented even when its record is identical (a same-version retry).
test("a later setup returns the window to waiting, and its identical result is a new attempt that is presented", async () => {
  const a = await endedEarly("code 23");
  try {
    await ownTicks(a);
    assert.equal(seen(a).recover, "Repair");
    a.moveSetup({ phase: "running", mutex: "held" }, readyHeld);
    await ownTicks(a);
    assert.equal(a.node("connection-title").textContent, "Cotal is updating");
    a.moveSetup(ended, setupEnds["code 23"]);
    await ownTicks(a); await shownAndFocused(a);
    assert.equal(a.receiptReads.taken, 2, "two setups, two takes");
    assert.equal(seen(a).recover, "Repair", "the second, identical result is presented");
    startedNothing(a);
  } finally { a.dom.window.close(); }
});

// A window that settled on a result keeps asking on its existing tick, so a setup that starts later is seen: the
// window goes back to waiting, and that setup's end is a new, late attempt that is presented and dispatches nothing.
// First start: a start-up result, then a later setup.
test("a window settled on a start-up result sees a later setup and presents its end as a late attempt, dispatching nothing", async () => {
  const a = await fresh("success");
  try {
    a.connect();
    await ownTicks(a);
    assert.match(seen(a).applied ?? "", /0\.199\.0/);
    a.moveSetup({ phase: "running", mutex: "held" }, readyHeld);
    await ownTicks(a);
    assert.ok(a.receiptReads.held >= 1, "the settled window asked again and saw the setup");
    assert.equal(a.node("connection-title").textContent, "Cotal is updating");
    a.moveSetup(ended, setupEnds["code 23"]);
    // The window's own learning, with no status push: its ticks, being shown, and focus from the tray.
    await ownTicks(a);
    await a.emit("desktop-shown"); await a.emit("desktop-tray-open");
    a.advance(60_000); await a.quietTick();
    assert.equal(a.receiptReads.taken, 2, "the later setup's result is a new take");
    assert.equal(seen(a).recover, "Repair", "and is presented");
    startedNothing(a);
    // Then a status push that answers ready at the target version retires Repair, as a real matching answer does.
    await a.push();
    assert.equal(seen(a).recover, null, "Repair is not kept after a matching ready answer");
    assert.equal(a.node("connection-title").textContent, "This computer is connected");
    assert.equal(a.receiptReads.taken, 2);
    startedNothing(a);
  } finally { a.dom.window.close(); }
});

// While a later setup holds the mutex, a status push from the still-running service does not end "Cotal is updating":
// only the result's end, or the bound on answers that cannot say, does.
test("a status push while a later setup holds the mutex keeps the window saying the update is in progress", async () => {
  const a = await fresh("success");
  try {
    a.connect();
    await ownTicks(a);
    a.moveSetup({ phase: "running", mutex: "held" }, { ...readyLive, appVersion: earlyTarget });
    for (let i = 0; i < 2; i++) { a.advance(60_000); await a.quietTick(); }
    assert.ok(a.receiptReads.held >= 1);
    assert.equal(a.node("connection-title").textContent, "Cotal is updating");
    await a.push();
    assert.equal(a.node("connection-title").textContent, "Cotal is updating", "a push while held does not clear it");
    startedNothing(a);
    // After the setup ends, its result is learned on a tick, and a matching ready push then shows the window connected.
    a.moveSetup(ended, setupEnds.success);
    for (let i = 0; i < 2; i++) { a.advance(60_000); await a.quietTick(); }
    assert.equal(a.receiptReads.taken, 2, "the later setup's end is a new take");
    await a.push();
    assert.equal(a.node("connection-title").textContent, "This computer is connected", "a matching ready answer after the release is not held back");
    startedNothing(a);
  } finally { a.dom.window.close(); }
});

// A later setup was seen held, then the answers stop saying: the mutex check cannot tell, or the ask itself is
// rejected. The update stays in progress through the first two such answers, also when a status push arrives after
// each, and the third shows the bound with Check again. Nothing is taken or dispatched meanwhile; once the real
// result arrives it is taken and the window is connected.
for (const miss of ["unknown", "rejected"] as const) for (const pushed of [false, true]) {
  test(`after a held answer, ${miss} answers keep the update in progress until the third${pushed ? ", with a status push after each" : ""}`, async () => {
    const a = await app({ platform: "win32", setup: ended, ...setupEnds.success,
      ...(miss === "rejected" ? { deliveryFailures: { count: 3, when: "before-take" as const } } : {}) });
    try {
      a.connect();
      await ownTicks(a);
      a.moveSetup({ phase: "running", mutex: "held" }, { ...readyLive, appVersion: earlyTarget });
      a.advance(60_000); await a.quietTick(); await a.push();
      assert.equal(a.node("connection-title").textContent, "Cotal is updating", "held");
      if (miss === "unknown") a.moveSetup({ phase: "ended", mutex: "unknown" }, setupEnds.success);
      else a.moveSetup(ended, setupEnds.success);
      for (let n = 1; n <= 3; n++) {
        a.advance(60_000); await a.quietTick();
        if (pushed) await a.push();
        assert.equal(miss === "unknown" ? a.receiptReads.unknown : a.receiptReads.failed, n, `miss ${n} reached the window`);
        if (n < 3) assert.equal(a.node("connection-title").textContent, "Cotal is updating", `still in progress after miss ${n}`);
        else assert.equal(seen(a).recover, "Check again", "the bound at the third");
      }
      assert.equal(a.receiptReads.taken, 1, "nothing taken while it could not say");
      startedNothing(a);
      if (miss === "unknown") a.moveSetup(ended, setupEnds.success);
      for (let i = 0; i < 2; i++) { a.advance(60_000); await a.quietTick(); }
      await a.push();
      assert.equal(a.receiptReads.taken, 2, "the real result is taken");
      assert.equal(a.node("connection-title").textContent, "This computer is connected");
      startedNothing(a);
    } finally { a.dom.window.close(); }
  });
}

// A stopped service with no problem of its own on the card: a later setup that holds its mutex shows the update in
// progress, which is correct; it is not a higher-priority problem that the update must leave in place.
test("a later setup that holds its mutex shows the update in progress over a stopped service with no problem of its own", async () => {
  const a = await fresh("success");
  try {
    a.connect();
    await ownTicks(a);
    await a.stop();
    for (let i = 0; i < 2; i++) { a.advance(60_000); await a.quietTick(); }
    const before = a.node("connection-title").textContent;
    assert.notEqual(before, "Cotal is updating", `before the setup the window shows its own state (${before})`);
    assert.equal(seen(a).recover, null, "with no action");
    const held = a.receiptReads.held;
    a.moveSetup({ phase: "running", mutex: "held" }, {});
    for (let i = 0; i < 2; i++) { a.advance(60_000); await a.quietTick(); }
    assert.ok(a.receiptReads.held >= held + 1, "the window asked and was told held");
    assert.equal(a.node("connection-title").textContent, "Cotal is updating");
    startedNothing(a);
  } finally { a.dom.window.close(); }
});

// A problem of higher priority already on the card, another copy running the background service, stays with its
// Repair while a later setup holds its mutex.
test("a held answer does not replace a higher-priority problem already standing on the card", async () => {
  const a = await app({ platform: "win32", setup: ended, ...setupEnds.success, recovery: true });
  try {
    a.connect();
    await ownTicks(a);
    await a.finishOwnership();
    for (let i = 0; i < 2; i++) { a.advance(60_000); await a.quietTick(); }
    assert.equal(a.node("connection-title").textContent, "Another copy of Cotal runs the background service");
    assert.equal(seen(a).recover, "Repair");
    const held = a.receiptReads.held;
    a.moveSetup({ phase: "running", mutex: "held" }, {});
    for (let i = 0; i < 2; i++) { a.advance(60_000); await a.quietTick(); }
    assert.ok(a.receiptReads.held >= held + 1, "the window asked and was told held");
    assert.equal(a.node("connection-title").textContent, "Another copy of Cotal runs the background service", "the standing problem stays");
    assert.equal(seen(a).recover, "Repair", "with its Repair");
    assert.equal(a.calls.some(call => ["repair-plan", "repair-apply", "setup", "install"].includes(call.op)), false, "no plan, apply or setup");
    assert.deepEqual(a.applyArgs, []);
  } finally { a.dom.window.close(); }
});

// A start-up code 25 finished once, then a later setup ending in code 25 for the same version: the late result offers
// Install again and applies nothing, and a reload of that window applies nothing either. No duplicate apply.
test("a start-up code 25 finished once and a later late code 25 apply exactly once in all, across a reload", async () => {
  const a = await fresh("code 25, finish unused");
  let kept: ReturnType<SetupApp["storage"]>;
  let attempt: string | undefined;
  try {
    await ownTicks(a);
    assert.deepEqual(a.applyArgs, [{ explicit: true }], "the start-up finish, once");
    a.moveSetup({ phase: "running", mutex: "held" }, { ...readyHeld, interrupted: false, interruptedAbout: false });
    await ownTicks(a);
    a.moveSetup(ended, { ...setupEnds["code 25, finish used"], appUpdate: { phase: "available", version: earlyTarget } as AppUpdate });
    await ownTicks(a); await shownAndFocused(a);
    assert.equal(a.receiptReads.taken, 2);
    assert.equal(seen(a).recover, "Install again", "the late code 25 is offered, not acted on");
    assert.deepEqual(a.applyArgs, [{ explicit: true }], "no second apply");
    kept = a.storage();
    attempt = a.retainedAttempt();
  } finally { a.dom.window.close(); }
  const reloaded = await app({ platform: "win32", installed: true, connected: true, agentsRead: true, appVersion: "0.198.0", interrupted: true, interruptedAbout: true,
    setup: ended, storageFrom: kept!, appUpdate: { phase: "available", version: earlyTarget } as AppUpdate,
    retainedOutcome: { result: setupEnds["code 25, finish used"].appReceipt, taken: "late", attempt } });
  try {
    await ownTicks(reloaded); await shownAndFocused(reloaded);
    assert.ok(reloaded.receiptReads.delivered >= 1, "the reload received the retained late outcome");
    assert.equal(reloaded.receiptReads.taken, 1, "nothing is taken again");
    assert.equal(reloaded.receiptReads.serviceRecord, 0, "the same attempt is not presented again");
    assert.deepEqual(reloaded.applyArgs, [], "a reload applies nothing");
  } finally { reloaded.dom.window.close(); }
});

// Native behaviour the renderer cannot show; these wait for the native function and the hosted desktop job.
const NOT_REACHED = "NOT REACHED: the native setup state and retained outcome do not exist yet; the hosted desktop job runs this once they do";
test("native: a late outcome does not change whether a relaunched app reopens its window (updater.rs reopen)", { skip: NOT_REACHED }, () => {});
test("native: a declined or skipped apply keeps an outcome the window has not received (updater.rs apply)", { skip: NOT_REACHED }, () => {});
test("native: a setup that starts and ends between two asks leaves a newer record that the next ask takes as a new attempt", { skip: NOT_REACHED }, () => {});
test("native: an OpenMutexW error other than not found is unknown, never absent (setup_state.rs)", { skip: NOT_REACHED }, () => {});
test("native: only a record taken at process open, with no setup mutex then, is delivered as a start-up result", { skip: NOT_REACHED }, () => {});

// The mutex check could not answer (neither present nor absent): that is not confirmed completion.
test("a setup end that cannot be confirmed takes nothing and shows no result until it is confirmed", async () => {
  const expected = await expectedAfter("success");
  const a = await early({ phase: "running", mutex: "held" }, "success");
  try {
    a.connect();
    a.moveSetup({ phase: "ended", mutex: "unknown" }, setupEnds.success);
    await ownTicks(a); await shownAndFocused(a);
    assert.equal(a.receiptReads.taken, 0, "an indeterminate read is not completion");
    assert.equal(seen(a).applied, null, "no result is shown from an unconfirmed end");
    a.moveSetup(ended, setupEnds.success);
    await ownTicks(a);
    assert.deepEqual(seen(a), expected.view);
    await noSecondTake(a);
  } finally { a.dom.window.close(); }
});

for (const statusError of ["NOT_RUNNING", "SERVICE_STOPPED", "DAEMON_LOST", "NOT_ANSWERING"]) {
  test(`an installed update keeps progress visible during ${statusError}`, async () => {
    const a = await app({ platform: "win32", appVersion: "0.197.1", installed: true, statusError,
      appReceipt: { schema: 1, from: "0.197.0", target: "0.197.1", phase: "installed", reopen: true } });
    try {
      assert.equal(a.node("sidebar-status-word").textContent, "Working");
      assert.equal(a.node("connection-title").textContent, "Cotal is updating");
      assert.equal(a.node("connection-description").textContent, "Restarting the background service…", "no continuity record, so no sentence about agents");
      assert.equal(a.node("recovery-panel").hidden, true);
      assert.equal(a.node("notice").textContent, "");
    } finally { a.dom.window.close(); }
  });
}

test("Windows app-only update finishes without pretending to restart a service", async () => {
  const a = await app({ installed: true, platform: "win32", appVersion: "0.214.1", statusError: "NOT_RUNNING",
    appReceipt: { schema: 1, from: "0.214.0", target: "0.214.1", phase: "installed", reopen: false, code: 0, outcome: "updated-app-only" } });
  try {
    assert.doesNotMatch(a.node("connection-description").textContent ?? "", /Restarting|Checking the background service/);
    a.advance(31_000);
    await a.emit("desktop-open-settings");
    assert.equal(a.node("applied-update").hidden, false);
    assert.equal(a.node("applied-update").textContent, "Updated to Cotal 0.214.1.");
    assert.equal(a.node("update-repair").hidden, true);
    assert.doesNotMatch(a.node("settings-update-summary").textContent ?? "", /Restarting|Checking the background service/);
  } finally { a.dom.window.close(); }
});

// After an applied update, a status read the bridge marks as finding no service set up is the update finished: there is no
// service to restart. A mark of true, or none, keeps the restart wait; so does a read made while the window runs an action.
// Every status read is refused with NOT_RUNNING carrying the row's mark. The harness's own refusal for a computer with no
// service carries no mark, so each row sets installed and lets statusError give the refusal.
test("an applied update on a computer with no background service shows as installed, with no restart wait", async () => {
  const receipt: AppUpdateReceipt = { schema: 1, from: "0.214.0", target: "0.214.1", phase: "installed", reopen: false };
  const restarting = /Restarting the background service/;
  const updated = "Updated to Cotal 0.214.1.";
  // Past the 30 s mark, Settings is opened, which draws the update summary again.
  const pastWait = async (a: Awaited<ReturnType<typeof app>>) => { a.advance(31_000); await a.emit("desktop-open-settings"); };
  const page = (a: Awaited<ReturnType<typeof app>>) => a.doc.body.textContent ?? "";
  const rows: [string, () => Promise<boolean>][] = [
    ...(["linux", "darwin"] as const).map((platform): [string, () => Promise<boolean>] => [`no_service_${platform}`, async () => {
      const a = await app({ platform, appVersion: "0.214.1", installed: true, statusError: "NOT_RUNNING", statusErrorDetail: () => ({ installed: false }), appReceipt: receipt });
      try {
        const before = a.node("applied-update").textContent === updated && !a.node("applied-update").hidden && !restarting.test(page(a));
        await pastWait(a);
        return before && a.node("applied-update").textContent === updated && !restarting.test(page(a)) && a.node("sidebar-status-word").textContent !== "Working";
      } finally { a.dom.window.close(); }
    }]),
    ...(["installed", "absent"] as const).map((label): [string, () => Promise<boolean>] => [label, async () => {
      const a = await app({ platform: "linux", appVersion: "0.214.1", installed: true, statusError: "NOT_RUNNING",
        statusErrorDetail: () => label === "installed" ? { installed: true } : undefined, appReceipt: receipt });
      try {
        const before = a.node("connection-description").textContent === "Restarting the background service…";
        await pastWait(a);
        return before && a.node("settings-update-summary").textContent === "Restarting the background service is taking longer than usual." && !page(a).includes(updated);
      } finally { a.dom.window.close(); }
    }]),
    ["no_update", async () => {
      const a = await app({ platform: "linux", appVersion: "0.214.1", installed: true, statusError: "NOT_RUNNING", statusErrorDetail: () => ({ installed: false }) });
      try {
        await pastWait(a);
        return !restarting.test(page(a)) && !page(a).includes("Updated to Cotal") && a.node("applied-update").hidden;
      } finally { a.dom.window.close(); }
    }],
    // The sign-in runs inside the window's action. Not ready, it sends install and then one status read, refresh's, while busy:
    // that read is the one that returns the mark, before the click resolves. The row counts it.
    ["during_action", async () => {
      let marked = false, markedReads = 0;
      const a = await app({ platform: "linux", appVersion: "0.214.1", installed: true, statusError: "NOT_RUNNING",
        statusErrorDetail: () => { if (!marked) return undefined; markedReads++; return { installed: false }; }, appReceipt: receipt });
      try {
        const before = restarting.test(page(a));
        const sent = a.calls.length;
        marked = true;
        await a.click("login");
        const ops = a.calls.slice(sent).map(r => r.op);
        const statusAfterInstall = ops.includes("install") && ops.indexOf("status", ops.indexOf("install")) > ops.indexOf("install");
        console.log(`  COUNT during_action marked_reads=${markedReads} status_after_install=${statusAfterInstall}`);
        return before && markedReads === 1 && statusAfterInstall && restarting.test(page(a)) && !page(a).includes(updated);
      } finally { a.dom.window.close(); }
    }],
    // The mark is read afresh on every status read: a later read without it puts the restart wait back, and one with it keeps
    // the update shown as done.
    ...([["mark_then_no_mark", undefined], ["mark_then_unit_found", { installed: true }], ["mark_then_mark", { installed: false }]] as const)
      .map(([label, later]): [string, () => Promise<boolean>] => [label, async () => {
        let detail: Record<string, unknown> | undefined = { installed: false };
        const a = await app({ platform: "linux", appVersion: "0.214.1", installed: true, statusError: "NOT_RUNNING", statusErrorDetail: () => detail, appReceipt: receipt });
        try {
          const first = a.node("applied-update").textContent === updated && !a.node("applied-update").hidden && !restarting.test(page(a));
          detail = later;
          await a.tick();
          if (label === "mark_then_mark") return first && a.node("applied-update").textContent === updated && !restarting.test(page(a));
          return first && a.node("connection-description").textContent === "Restarting the background service…" && !page(a).includes(updated);
        } finally { a.dom.window.close(); }
      }]),
    // The updater's service record replaces the receipt with a new object for the same target. The mark names the target, so
    // the update stays done whatever that record says; a record for another target leaves the receipt as it was.
    ...([["enriched_receipt_stays_done", "0.214.1"], ["enriched_other_target", "0.214.0"]] as const)
      .map(([label, target]): [string, () => Promise<boolean>] => [label, async () => {
        let detail: Record<string, unknown> | undefined = { installed: false };
        const a = await app({ platform: "linux", appVersion: "0.214.1", installed: true, statusError: "NOT_RUNNING", statusErrorDetail: () => detail, appReceipt: receipt });
        try {
          await a.emit("desktop-update-service", { target, outcome: "started-unconfirmed", code: 23 });
          const done = a.node("applied-update").textContent === updated && !restarting.test(a.node("connection-description").textContent ?? "");
          if (label === "enriched_other_target") return done;
          // The control: a later read with no mark ends it, and the record's own sentence shows.
          detail = undefined;
          await a.tick();
          return done && a.node("connection-description").textContent === "Cotal 0.214.1 is installed, but its background service has not answered. Repair starts it."
            && !page(a).includes(updated);
        } finally { a.dom.window.close(); }
      }]),
    // A status watch frame that answers ends the mark when it arrives, also while the window is busy and holds the frame for
    // later. The window opens on a ready read at another version, which opens the watch and verifies nothing; a space change,
    // which is not an action, then reads status alone, refused and marked, which sets the mark. A held manual update check keeps
    // the window busy on the native check alone, with no status read of its own. The frame answers at that other version, so
    // only the mark clearing ends "done".
    ...([["answer_while_busy_clears", true, true], ["answer_while_idle_clears", false, true], ["no_frame_mark_holds", true, false]] as const)
      .map(([label, busy, frame]): [string, () => Promise<boolean>] => [label, async () => {
        const a = await app({ platform: "linux", appVersion: "0.214.1", installed: true, count: 2, statusErrorDetail: () => ({ installed: false }), appReceipt: receipt,
          appUpdate: { phase: "current" }, homeStatus: { state: "ready", version: "0.214.0", compatibleServiceVersion: true, managers: [] } });
        try {
          const watched = a.calls.some(r => r.op === "status-watch");
          a.options.statusOnlyError = "NOT_RUNNING";
          const select = a.node<HTMLSelectElement>("space");
          select.value = "other"; select.dispatchEvent(new a.dom.window.Event("change")); await settle();
          const marked = a.node("applied-update").textContent === updated;
          const reads = a.calls.filter(r => r.op === "status").length;
          if (busy) { a.pauseCheck(); await a.emit("desktop-open-settings"); await a.click("check-updates"); }
          if (frame) await a.push();
          const shown = a.node("applied-update").textContent === updated;
          const noRead = a.calls.filter(r => r.op === "status").length === reads;
          if (busy) await a.finishCheck();
          return watched && marked && noRead && (frame ? !shown : shown);
        } finally { a.dom.window.close(); }
      }]),
  ];
  const wrong: string[] = [];
  for (const [label, run] of rows) if (!await run()) wrong.push(label);
  assert.deepEqual({ rows: rows.length, wrong }, { rows: 14, wrong: [] });
});

test("a continuity loss reports the installed version and no update recovery button", async () => {
  const receipt = { schema: 1, from: "0.197.0", target: "0.197.1", phase: "installed", reopen: true, code: 23, outcome: "updated-with-loss", continuity: { state: "lost", lost: [{ kind: "agent", name: "writer", space: "team", now: "absent" }] } } as unknown as AppUpdateReceipt;
  const a = await app({ platform: "win32", appVersion: "0.197.1", installed: true, appReceipt: receipt });
  try {
    assert.equal(a.node("applied-update").textContent, "Cotal 0.197.1 is installed, but writer stopped while it was installing.");
    assert.notEqual(a.node("connection-title").textContent, "Cotal is updating", "an update that stopped partway is not in progress");
    assert.equal(a.node("notice").textContent, "");
    assert.equal(a.node("applied-update-retry").hidden, true);
    assert.equal(a.node("recovery-panel").hidden, true);
  } finally { a.dom.window.close(); }
});

// The updater recorded that it started the new service and it never answered, before this window listened: the window
// reads the record when it opens, so it does not depend on having heard the event.
test("a record written before the window listens still shows Repair needed with its one button", async () => {
  const a = await app({ appVersion: "0.198.0", installed: true, statusError: "NOT_RUNNING", appReceipt: { schema: 1, from: "0.197.1", target: "0.198.0", phase: "installed", reopen: true }, serviceRecord: { target: "0.198.0", outcome: "started-unconfirmed", code: 23 } });
  try {
    await settle();
    assert.equal(a.node("connection-title").textContent, "Cotal couldn't finish updating");
    assert.equal(a.node("connection-description").textContent, "Cotal 0.198.0 is installed, but its background service has not answered. Repair starts it.");
    assert.equal(a.node("recovery-panel").hidden, false);
    assert.equal(a.node("recover").textContent, "Repair");
    assert.doesNotMatch(a.doc.body.textContent ?? "", /Couldn't restart the background service/);
  } finally { a.dom.window.close(); }
});

// The record clears by itself: once a status frame answers on the target version, the same record no longer shows.
test("a record is not shown once the service answers on the target version", async () => {
  const a = await app({ appVersion: "0.198.0", installed: true, appReceipt: { schema: 1, from: "0.197.1", target: "0.198.0", phase: "installed", reopen: true }, serviceRecord: { target: "0.198.0", outcome: "started-unconfirmed", code: 23 } });
  try {
    await settle();
    assert.notEqual(a.node("connection-title").textContent, "Cotal couldn't finish updating");
    assert.doesNotMatch(a.node("connection-description").textContent ?? "", /has not answered\. Repair starts it/);
    assert.notEqual(a.node("connection-title").textContent, "This computer needs a repair");
  } finally { a.dom.window.close(); }
});

test("a record for another version is not shown, and no record keeps the update in progress", async () => {
  const other = await app({ appVersion: "0.198.0", installed: true, appReceipt: { schema: 1, from: "0.197.1", target: "0.198.0", phase: "installed", reopen: true }, serviceRecord: { target: "0.197.0", outcome: "started-unconfirmed", code: 23 } });
  try {
    await settle();
    assert.notEqual(other.node("connection-title").textContent, "Cotal couldn't finish updating");
  } finally { other.dom.window.close(); }
  const none = await app({ appVersion: "0.198.0", installed: true, appReceipt: { schema: 1, from: "0.197.1", target: "0.198.0", phase: "installed", reopen: true } });
  try {
    await settle();
    assert.notEqual(none.node("connection-title").textContent, "Cotal couldn't finish updating");
  } finally { none.dom.window.close(); }
});

for (const ready of [false, true]) for (const receipt of ["none", "installed", "code-23"]) {
  test(`activation preserves ${ready ? "ready" : "starting"} space controls with ${receipt} receipt`, async () => {
    const target = "0.198.0", older = "0.197.1", unknown = "Cotal couldn't confirm the new version is running.";
    const homeStatus: Record<string, unknown> = {
      state: "ready", version: older, agents: [{ space: "team", state: "unreadable" }],
      managers: [ready ? { space: "team", state: "answering", instanceId: "manager", connectors: [{ agent: "codex", state: "available" }] } : { space: "team", state: "starting" }],
      account: { mode: "account", idpUrl: COTAL_CLOUD_IDP, sub: "user-1", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: ready ? "connected" : "starting" }] },
    };
    const a = await app({ installed: true, platform: "win32", homeStatus, appVersion: target,
      appUpdate: { phase: "current" }, appReceipt: receipt === "none" ? undefined : { schema: 1, from: older, target, phase: "installed", reopen: true,
        ...(receipt === "code-23" ? { code: 23, outcome: "started-unconfirmed" as const, continuity: { state: "unconfirmed" as const } } : {}) } });
    try {
      const states = [
        ["preparing", "Preparing the Cotal update…"], ["switching", "Switching to the new version of Cotal…"],
        ["worker-restarting", "Restarting the background service…"], ["retry-pending", "Cotal will try switching versions again."],
        ["attempt-failed", "Cotal couldn't switch to the new version."], ["future-state", unknown], [undefined, unknown],
      ] as const;
      for (const [state, line] of states) {
        homeStatus.generation = { installed: target, running: older, ...(state ? { state } : {}), waiting: "activation failed: obsolete", reason: "not evidence" };
        await a.push();
        assert.equal(a.node("sidebar-status-word").textContent, ready ? "Working" : "Reconnecting", state);
        assert.equal(a.doc.querySelector("#connected-spaces .space-word")?.textContent, ready ? "Working" : "Reconnecting", state);
        assert.equal(a.node("connected-panel").hidden, false);
        for (const id of ["another-space", "dashboard"]) {
          assert.equal(a.node(id).hidden, !ready, `${state}: ${id}`);
          if (ready) assert.equal(a.node<HTMLButtonElement>(id).disabled, false, id);
        }
        assert.equal(a.node("applied-update").hidden, false);
        assert.equal(a.node("applied-update").textContent, line);
        assert.equal(a.node("recovery-panel").hidden, true);
        await a.click("view-settings");
        assert.equal(a.node("settings-update-summary").textContent, line);
        await a.click("view-connection");
      }
      delete homeStatus.generation;
      await a.push();
      assert.equal(a.node("applied-update").hidden, receipt === "none");
      if (receipt !== "none") {
        assert.equal(a.node("applied-update").textContent, unknown);
        await a.click("view-settings");
        assert.equal(a.node("settings-update-summary").textContent, unknown);
      }
      assert.deepEqual(a.calls.filter(call => ["setup", "install", "space-intent", "service-disconnect", "restart"].includes(call.op)), []);
    } finally { a.dom.window.close(); }
  });
}

test("legacy wait text proves neither activation nor continuity on Home or in Settings", async () => {
  // Each wait is graded on its own, so a failure in one still runs the other.
  const failures: string[] = [];
  for (const waiting of ["1 seat(s) in team", "workflow run run-11111111111111111111111111111111 in space team"]) {
    const homeStatus = { state: "ready", version: "0.197.1", agents: [], generation: { installed: "0.197.1", running: "0.197.0", waiting },
      managers: [{ space: "team", state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }] }],
      account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] } };
    const a = await app({ appVersion: "0.197.1", installed: true, homeStatus, appReceipt: { schema: 1, from: "0.197.0", target: "0.197.1", phase: "installed", reopen: true } });
    try {
      assert.equal(a.node("sidebar-status-word").textContent, "Working", waiting);
      assert.equal(a.node("connection-title").textContent, "This computer is connected", waiting);
      assert.equal(a.node("applied-update").textContent, "Cotal couldn't confirm the new version is running.", waiting);
      assert.doesNotMatch(a.doc.querySelector(".connection-card")?.textContent ?? "", /Waiting for (running agents|a workflow)/, `${waiting}: Home has no waiting sentence`);
      await a.click("view-settings");
      assert.doesNotMatch(a.node("settings-update-summary").textContent ?? "", /Waiting for/, `${waiting}: nor has Settings`);
      assert.equal(a.node("settings-update-summary").textContent, "Cotal couldn't confirm the new version is running.", `${waiting}: Settings says what Home says`);
    } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
    finally { a.dom.window.close(); }
  }
  assert.deepEqual(failures, []);
});

test("while an update downloads, Home says Cotal is updating with the download line and no sentence about agents", async () => {
  const version = "0.165.0";
  const a = await app({ installed: true, connected: true, platform: "win32", autoUpdates: true, appUpdate: { phase: "ready", version } });
  try {
    a.failApply({ phase: "failed", version, reason: lateStatusReason, reasonCode: "status-timeout" });
    await a.emit("desktop-hidden");
    const release = a.holdApply();
    try {
      a.advance(600_000);
      await a.tick();
      await a.emit("desktop-shown");
      await a.emit("desktop-update", { phase: "downloading", version, downloaded: 25, total: 100 });
      assert.equal(a.node("sidebar-status-word").textContent, "Working");
      assert.equal(a.node("connection-title").textContent, "Cotal is updating");
      assert.match(a.node("connection-description").textContent ?? "", /^Downloading Cotal 0\.165\.0/);
      assert.doesNotMatch(a.node("connection-description").textContent ?? "", /Your agents keep running/);
      assert.equal(a.node("recovery-panel").hidden, true);
    } finally { release(); await settle(); }
  } finally { a.dom.window.close(); }
});

test("while the agent apps are checked after an update, Home keeps the connected space and names the check", async () => {
  const homeStatus = { state: "ready", version: "0.197.1", agents: [{ space: "team", state: "unreadable" }],
    managers: [{ space: "team", state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }] }],
    account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] } };
  const a = await app({ appVersion: "0.197.1", installed: true, homeStatus, appReceipt: { schema: 1, from: "0.197.0", target: "0.197.1", phase: "installed", reopen: true } });
  try {
    assert.equal(a.node("sidebar-status-word").textContent, "Working");
    assert.equal(a.node("connection-title").textContent, "This computer is connected");
    assert.equal(a.node("applied-update").hidden, false);
    assert.equal(a.node("applied-update").textContent, "Checking agent apps…");
    assert.equal(a.node("recovery-panel").hidden, true);
  } finally { a.dom.window.close(); }
});

test("the elapsed-time line is hidden while the word is Working and still shows for a setup wait", async () => {
  const homeStatus = { state: "ready", version: "0.197.1", agents: [], generation: { installed: "0.197.1", running: "0.197.0", waiting: "1 seat(s) in team" },
    managers: [{ space: "team", state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }] }],
    account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] } };
  const updating = await app({ appVersion: "0.197.1", installed: true, homeStatus, appReceipt: { schema: 1, from: "0.197.0", target: "0.197.1", phase: "installed", reopen: true } });
  try {
    assert.equal(updating.node("sidebar-status-word").textContent, "Working");
    assert.equal(updating.node("connection-title").textContent, "This computer is connected");
    updating.advance(5_000); await updating.tick();
    assert.equal(updating.node("connection-wait-time").hidden, true, "an update that is Working shows no timer after 5 s");
  } finally { updating.dom.window.close(); }

  const setup = await app({ installed: true });
  try {
    await setup.click("connect");
    setup.advance(5_000); await setup.tick();
    assert.equal(setup.node("connection-wait-time").hidden, false, "a setup wait still shows its timer after 5 s");
    assert.match(setup.node("connection-wait-time").textContent ?? "", /^Waiting for \d+ s$/);
  } finally { setup.dom.window.close(); }
});

test("the terminal command note waits for Home after updating and appears on only one launch", async () => {
  let claims = 0;
  const options = { commandLineUnavailable: true, takeCommandLineNote: () => ++claims === 1 };
  const updating = await app({ ...options, appVersion: "0.197.1", appReceipt: { schema: 1, from: "0.197.0", target: "0.197.1", phase: "installed", reopen: true } });
  try {
    assert.equal(updating.node("connection-title").textContent, "Cotal is updating");
    assert.equal(updating.node("connection-description").textContent, "Restarting the background service…");
    assert.equal(updating.node("command-line-note").hidden, true);
    assert.equal(claims, 0);
  } finally { updating.dom.window.close(); }

  const first = await app(options);
  try {
    const note = first.node("command-line-note");
    assert.equal(note.hidden, false);
    assert.equal(note.textContent, "The cotal terminal command isn't set up for your shell (tcsh). Everything in Cotal works without it.");
    assert.equal(note.getAttribute("role"), "status");
    assert.equal(first.node("notice").classList.contains("error"), false);
    await first.click("view-settings");
    assert.equal(note.hidden, true);
    await first.click("view-connection");
    assert.equal(note.hidden, false);
    assert.equal(claims, 1);
  } finally { first.dom.window.close(); }

  const later = await app(options);
  try { assert.equal(later.node("command-line-note").hidden, true); }
  finally { later.dom.window.close(); }
});

test("computer name edits save, cancel and reject invalid input before request", async () => {
  const a = await app({ installed: true });
  try {
    await a.click("login"); await a.login();
    await a.click("view-settings"); await a.click("settings-name");
    a.node<HTMLInputElement>("computer-name-input").value = "  Named laptop  ";
    a.node<HTMLFormElement>("computer-name-form").requestSubmit(); await settle();
    assert.equal(a.node("machine-name").textContent, "Named laptop");
    assert.equal(a.node("settings-computer").textContent, "Named laptop");
    assert.equal(a.calls.filter(r => r.op === "name").length, 1);
    await a.click("settings-name"); a.node<HTMLInputElement>("computer-name-input").value = "";
    a.node<HTMLFormElement>("computer-name-form").requestSubmit(); await settle();
    assert.match(a.node("computer-name-error").textContent ?? "", /1 to 128/);
    assert.equal(a.calls.filter(r => r.op === "name").length, 1);
    await a.click("cancel-computer-name"); assert.equal(a.node("machine-name").textContent, "Named laptop");
    await a.click("settings-name");
    a.node("computer-name-input").dispatchEvent(new a.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(a.node("computer-name-form").hidden, true);
  } finally { a.dom.window.close(); }
});

test("a later status check clears a daemon-not-running error", async () => {
  const a = await app({ installed: true });
  try {
    await a.click("login"); await a.login();
    const before = a.node("connection-title").textContent;
    await a.stopByYou();
    await a.tick();
    assert.equal(a.node("connection-title").textContent, "The background service is stopped");
    assert.equal(a.node("details").hidden, true);
    a.arm();
    await a.tick();
    assert.equal(a.node("connection-title").textContent, before);
    assert.equal(a.node("details").hidden, true);
    assert.equal(a.node("refusal-detail").textContent, "");
  } finally { a.dom.window.close(); }
});

test("a later status check keeps an error the status check did not raise", async () => {
  const a = await app({ installed: true });
  try {
    await a.click("login"); await a.login();
    await a.emit("deep-link://new-url", ["cotal://one", "cotal://two"]);
    assert.equal(a.node("connection-title").textContent, "That didn't finish");
    await a.stopByYou();
    await a.tick();
    a.arm();
    assert.equal(a.node("refusal-detail").textContent, "Open one computer-connection link at a time.");
    await a.tick();
    assert.equal(a.node("connection-title").textContent, "That didn't finish");
    assert.equal(a.node("refusal-detail").textContent, "Open one computer-connection link at a time.");
  } finally { a.dom.window.close(); }
});

test("Start service starts a stopped background service and leaves no notice", async () => {
  const a = await app({ installed: true });
  try {
    await a.click("login"); await a.login();
    const before = a.node("connection-title").textContent;
    await a.stopByYou();
    await a.tick();
    assert.equal(a.node("recover").textContent, "Start service");
    assert.equal(a.node("connection-description").textContent, "Start it to manage agents on this computer.");
    assert.equal(a.node("details").hidden, true);
    assert.equal(a.node<HTMLButtonElement>("connect").disabled, true);
    const from = a.calls.length;
    await a.click("recover");
    assert.deepEqual(a.calls.slice(from).map(call => call.op).filter(op => op === "start"), ["start"]);
    assert.equal(a.node("connection-title").textContent, before);
    assert.equal(a.node("notice").textContent, "");
    assert.equal(a.node("notice").hidden, true);
    assert.equal(a.node("details").hidden, true);
    assert.equal(a.node<HTMLButtonElement>("connect").disabled, false);
  } finally { a.dom.window.close(); }
});

test("Start service offers Repair when the recorded native unit is gone", async () => {
  const a = await app({ installed: true, serviceState: "missing-unit-source" });
  try {
    await a.click("login"); await a.login();
    await a.stopByYou();
    await a.tick();
    assert.equal(a.node("recover").textContent, "Start service");
    await a.click("recover");
    assert.equal(a.node("refusal-detail").textContent, "TARGET_NOT_FOUND\nCotal couldn't find the installed background service to start it.");
    assert.equal(a.node("recovery-panel").hidden, false);
    assert.equal(a.node("recover").textContent, "Repair");
    const beforeRepair = a.calls.length;
    await a.click("recover");
    assert.equal(a.calls.slice(beforeRepair).filter(call => call.op === "repair-plan").length, 1);
    assert.equal(a.node("repair-panel").hidden, false);
  } finally { a.dom.window.close(); }
});

test("Windows registration refusal offers Try again and retries Start service", async () => {
  const a = await app({ platform: "win32", installed: true, serviceState: "task-registration-refused" });
  try {
    await a.click("login"); await a.login();
    const readyTitle = a.node("connection-title").textContent;
    await a.stopByYou();
    await a.tick();
    assert.equal(a.node("recover").textContent, "Start service");
    await a.click("recover");
    assert.equal(a.node("connection-title").textContent, "The background service couldn't be set up again");
    assert.equal(a.node("connection-description").textContent, "Its scheduled task is missing and Windows refused to add it back, so the service can't start. Nothing else was changed. If this keeps happening, something on this PC is stopping Cotal from adding scheduled tasks.");
    assert.equal(a.node("recover").textContent, "Try again");
    a.options.serviceState = undefined;
    const before = a.calls.length;
    await a.click("recover");
    assert.equal(a.calls.slice(before).filter(call => call.op === "start").length, 1);
    assert.equal(a.node("connection-title").textContent, readyTitle);
  } finally { a.dom.window.close(); }
});

test("Linux sign-in offers Repair when the surviving service has no receipt", async () => {
  const a = await app({ platform: "linux", serviceState: "missing-receipt" });
  try {
    assert.equal(a.node("recovery-panel").hidden, true);
    await a.click("login");
    assert.equal(a.calls.some(call => call.op === "install"), true);
    assert.equal(a.calls.some(call => call.op === "login"), false);
    assert.equal(a.node("refusal-detail").textContent, "TARGET_NOT_FOUND\nThe background service refused this request. Repair shows what it found.");
    assert.equal(a.node("recovery-panel").hidden, false);
    assert.equal(a.node("recover").textContent, "Repair");
    const beforeRepair = a.calls.length;
    await a.click("recover");
    assert.equal(a.calls.slice(beforeRepair).filter(call => call.op === "repair-plan").length, 1);
    assert.equal(a.node("repair-panel").hidden, false);
  } finally { a.dom.window.close(); }
});

test("a stop the person made reads Service stopped in the window and the tray", async () => {
  const a = await app({ installed: true, connected: true, account: { hostSupport: "supported", spaces: [{ space: "s", desired: true, observed: "connected" }] } });
  try {
    await a.click("login"); await a.login();
    await a.stopByYou();
    await a.tick();
    assert.equal(a.node("connection-title").textContent, "The background service is stopped");
    assert.equal(a.node("connection-description").textContent, "Start it to manage agents on this computer.");
    assert.equal(a.node("sidebar-status-word").textContent, "Needs you");
    assert.equal(a.node("recover").textContent, "Start service");
  } finally { a.dom.window.close(); }
});

test("Repair for a computer removed from the account says so and offers Sign in, without applying anything", async () => {
  const a = await app({ installed: true, connected: true, removedAccount: true });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    assert.match(a.node("repair-steps").textContent ?? "", /This computer was removed from your account\. Sign in to add it back\./);
    assert.equal(a.node("repair-apply").textContent, "Sign in");
    const before = a.calls.length;
    await a.click("repair-apply");
    assert.equal(a.calls.slice(before).filter(call => call.op === "repair-apply").length, 0, "nothing is applied for a sign-in only the person can give");
    assert.ok(a.calls.slice(before).some(call => call.op === "login"), "the button starts sign-in");
    assert.equal(a.node("repair-panel").hidden, true);
  } finally { a.dom.window.close(); }
});

test("the tray's Repair item opens the Repair panel with a fresh plan and changes nothing", async () => {
  const a = await app({ installed: true, connected: true });
  try {
    await a.click("login"); await a.login();
    const before = a.calls.length;
    await a.emit("desktop-open-repair");
    assert.deepEqual(a.calls.slice(before).map(call => call.op), ["repair-plan", "about"]);
    assert.equal(a.node("repair-panel").hidden, false);
    assert.equal(a.node("repair-apply").textContent, "Done", "nothing to fix, so the only button closes the panel");
  } finally { a.dom.window.close(); }
});

test("Settings › Advanced has Repair this computer, which opens the same Repair on Connection", async () => {
  const a = await app({ installed: true, connected: true });
  try {
    await a.click("login"); await a.login();
    await a.click("view-settings");
    const before = a.calls.length;
    await a.click("settings-repair");
    assert.deepEqual(a.calls.slice(before).map(call => call.op), ["repair-plan", "about"], "it reads a plan and ownership and changes nothing");
    assert.equal(a.node("view-connection").getAttribute("aria-selected"), "true");
    assert.equal(a.node("repair-panel").hidden, false);
  } finally { a.dom.window.close(); }
});

test("a watch update without an ownership observation leaves the Repair offer in place", async () => {
  const a = await app({ installed: true, connected: true, recovery: true });
  try {
    assert.equal(a.doc.querySelector(".app.loading"), null, "the main screen opens while ownership is pending");
    assert.equal(a.node("recovery-panel").hidden, true);
    await a.click("login"); await a.login();
    await a.finishOwnership();
    assert.equal(a.node("connection-title").textContent, "Another copy of Cotal runs the background service");
    assert.equal(a.node("recover").textContent, "Repair");
    const calls = a.calls.length;
    a.options.recovery = false;
    await a.push();
    assert.equal(a.calls.slice(calls).some(call => call.op === "about" || call.op === "status"), false);
    assert.equal(a.node("recovery-panel").hidden, false, "a status update does not replace the ownership observation");
  } finally { a.dom.window.close(); }
});

test("Repair reads ownership again and clears a stale other-copy offer", async () => {
  const a = await app({ installed: true, connected: true, recovery: true });
  try {
    await a.click("login"); await a.login();
    await a.finishOwnership();
    assert.equal(a.node("connection-title").textContent, "Another copy of Cotal runs the background service");
    const ownershipReads = () => a.calls.filter(call => call.op === "about" && (call as { ownership?: boolean }).ownership).length;
    const before = ownershipReads();
    a.options.recovery = false;
    await a.push();
    assert.equal(ownershipReads(), before, "a watch frame does not read ownership");
    await a.stop(); a.arm();
    const statusReads = a.calls.filter(call => call.op === "status").length;
    await a.tick();
    assert.ok(a.calls.filter(call => call.op === "status").length > statusReads, "a status read took place");
    assert.equal(ownershipReads(), before, "a status read does not read ownership");
    assert.equal(a.node("recover").textContent, "Repair");
    await a.click("recover");
    assert.equal(ownershipReads(), before + 1, "pressing Repair reads ownership again");
    assert.match(a.node("repair-steps").textContent ?? "", /This copy of Cotal runs the background service\./);
    assert.equal(a.node("repair-apply").textContent, "Done");
    await a.click("repair-apply");
    assert.equal(a.node("recovery-panel").hidden, true);
    assert.notEqual(a.node("connection-title").textContent, "Another copy of Cotal runs the background service");
  } finally { a.dom.window.close(); }
});

test("a refused hosted Manager shows its reason without the command it names, and offers Repair", async () => {
  const a = await app({ installed: true, managerRefused: true });
  try {
    await a.click("login"); await a.login();
    // A status read during sign-in never replaces the selected space; the next one shows the refused agent host.
    await a.tick();
    assert.equal(a.node("recover").textContent, "Repair");
    assert.equal(a.node("connection-title").textContent, "The agent host for this space stopped", "finding 10: the card names the agent host, not a generic problem");
    const detail = a.node("refusal-detail").textContent ?? "";
    assert.match(detail, /The agent host for this space stopped\. The background service said: Manager cleanup identity differs from its recorded instance/, "Details keeps the reason after a plain sentence");
    assert.doesNotMatch(detail, /`|cotal\s|deregister/, "the terminal next step stays out of Details");
  } finally { a.dom.window.close(); }
});

test("a Manager refused because the service manager was silent shows its own sentence and Check again", async () => {
  const raw = "The user service manager did not answer the check that hosted Managers need before they start";
  const a = await app({ installed: true }, [{ space: "team", state: "refused", restarts: 3, hostingIntent: true, startupFailure: "service-manager-silent", reason: raw, lastRefusal: raw, next: "correct the cause and run `cotal daemon setup --space team`" }]);
  try {
    await a.click("login"); await a.login();
    await a.tick();
    assert.equal(a.node("connection-title").textContent, "The agent host can't start yet");
    assert.equal(a.node("connection-description").textContent, "This computer's service manager didn't answer in time, so the agent host for this space can't start yet.");
    assert.equal(a.node("recovery-panel").hidden, false);
    assert.equal(a.node("recover").textContent, "Check again");
    assert.equal(a.node("recover").dataset.action, "refresh");
    const shown = `${a.node("connection-title").textContent} ${a.node("connection-description").textContent} ${a.node("refusal-detail").textContent}`;
    assert.doesNotMatch(shown, /systemd-run|`|cotal daemon/, "the window names no command and does not claim systemd is missing");
  } finally { a.dom.window.close(); }
});

test("a Manager that is still starting shows the Starting card and no Repair", async () => {
  const a = await app({ installed: true, managerStarting: { reason: "waiting for the hosted Manager to initialize and register", startedAgoMs: 1_000 } });
  try {
    await a.click("login"); await a.login();
    await a.tick();
    assert.equal(a.node("sidebar-status-word").textContent, "Reconnecting");
    assert.equal(a.node("connection-title").textContent, "This computer is starting");
    assert.equal(a.node("recovery-panel").hidden, true, "a start still inside its bound is not a failure");
    assert.match(a.node("refusal-detail").textContent ?? "", /waiting for the hosted Manager to initialize and register/, "Details keeps the reason while the card stays Starting");
    a.options.managerStarting = undefined;
    await a.push();
    assert.equal(a.node("refusal-detail").textContent, "", "the next status that no longer reports the reason clears it");
  } finally { a.dom.window.close(); }
});

test("a start that outlasts its bound becomes the failure card with Repair", async () => {
  const a = await app({ installed: true, managerStarting: { reason: "waiting for the hosted Manager to initialize and register", startedAgoMs: 90_000 } });
  try {
    await a.click("login"); await a.login();
    await a.tick();
    assert.equal(a.node("recover").textContent, "Repair");
    assert.equal(a.node("connection-title").textContent, "The agent host for this space stopped");
  } finally { a.dom.window.close(); }
});

const DIGEST = "e".repeat(64);
const COMMAND_LINE = /`|\bcotal\s|\bnpm\b|\/home\/|seed --repair/;

test("a space stopped on its connector setup offers one Repair, which sets the connectors up again and returns to connected", async () => {
  const a = await app({ installed: true, seedFailed: true });
  try {
    await a.click("login"); await a.login();
    // A status read during sign-in never replaces the selected space; the next one shows the refused agent host.
    await a.tick();
    assert.equal(a.node("connection-title").textContent, "The agent host for this space stopped");
    const buttons = [...a.doc.querySelectorAll<HTMLButtonElement>("button")].filter(button => !button.hidden && !button.closest("[hidden]") && button.textContent === "Repair");
    assert.equal(buttons.length, 1, "exactly 1 Repair button on the screen");
    assert.equal(a.node("recover").textContent, "Repair");
    assert.doesNotMatch(a.node("refusal-detail").textContent ?? "", COMMAND_LINE, "Details names no command, no npm and no path");
    const before = a.calls.length;
    await a.click("recover");
    assert.deepEqual(a.calls.slice(before).map(call => call.op), ["repair-plan", "about"], "opening Repair changes nothing");
    const rows = [...a.node("repair-steps").children].map(li => li.textContent);
    assert.ok(rows.includes("Cotal couldn't set up the agent app connectors on this computer.Set up the agent app connectors again."), "the panel names the connector fix");
    assert.equal(a.node("repair-consent").hidden, true, "it stops nothing, so it asks nothing");
    assert.equal(a.node("repair-apply").textContent, "Repair");
    await a.click("repair-apply");
    const applied = a.calls.filter(call => call.op === "repair-apply");
    assert.equal(applied.length, 1, "1 apply");
    assert.deepEqual(JSON.parse(JSON.stringify(applied[0])), { op: "repair-apply", digest: "c".repeat(64), consent: [] });
    assert.equal(a.node("repair-title").textContent, "The agent app connectors were set up again. Those spaces were started again.", "one line says what was fixed");
    assert.deepEqual([...a.node("repair-steps").children].map(li => li.textContent), [], "done steps aren't listed");
    await a.click("repair-apply");
    await a.tick();
    assert.equal(a.node("repair-panel").hidden, true);
    assert.equal(a.node("connection-title").textContent, "This computer is connected", "the screen returns to connected");
    assert.equal(a.node("sidebar-status-word").textContent, "Working", "the sidebar word says Working");
    assert.equal(a.node("recovery-panel").hidden, true, "no recovery button is left to press");
    assert.equal(a.node("details").hidden, true, "nothing is left in Details");
  } finally { a.dom.window.close(); }
});

test("a connector repair that fails says so in plain words, and Details shows no command line", async () => {
  const a = await app({ installed: true, seedFailed: true, seedRepairFails: true });
  try {
    await a.click("login"); await a.login();
    await a.tick();
    await a.click("recover");
    await a.click("repair-apply");
    const rows = [...a.node("repair-steps").children];
    assert.equal(rows.length, 1, "the spaces step after it did not run");
    assert.equal(rows[0]!.getAttribute("data-outcome"), "failed");
    assert.match(rows[0]!.textContent ?? "", /Cotal couldn't set up the agent app connectors\. Details shows what the background service said\./);
    const detail = a.node("refusal-detail").textContent ?? "";
    assert.doesNotMatch(detail, COMMAND_LINE, "the service's reason names commands and paths, so Details keeps only the plain words");
    assert.match(detail, /Cotal couldn't set up the agent app connectors\./);
  } finally { a.dom.window.close(); }
});
const stoppedService = { step: "service-running", outcome: "fix", consent: "start-stopped", found: "The background service is not running.", change: "Start the background service." };

test("finding 4: starting a stopped service asks first and sends the start-stopped consent", async () => {
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [stoppedService] }, repairApply: { repaired: true, remaining: [], steps: [{ ...stoppedService, changed: "The background service was started." }] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    assert.equal(a.node("repair-consent").textContent, "The background service was stopped on this computer. Repair starts it again.");
    await a.click("repair-apply");
    assert.deepEqual(JSON.parse(JSON.stringify(a.calls.find(call => call.op === "repair-apply"))), { op: "repair-apply", digest: DIGEST, consent: ["start-stopped"] });
  } finally { a.dom.window.close(); }
});

test("finding 5: a newer copy of Cotal is not replaced; the one button checks for an update to this app", async () => {
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [{ step: "service-owner", outcome: "cannot", action: "update", owner: { kind: "app" }, found: "A newer copy of Cotal runs the background service. Update this app, then repair again." }] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    assert.equal(a.node("repair-apply").textContent, "Check for updates");
    const before = a.calls.length;
    await a.click("repair-apply");
    assert.equal(a.calls.slice(before).filter(call => call.op === "repair-apply").length, 0, "nothing is applied");
    assert.ok(a.calls.slice(before).some(call => call.op === "update-latest"), "the button checks for an update");
  } finally { a.dom.window.close(); }
});

test("finding 6: a move whose agents cannot be read says any agents it runs stop", async () => {
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [{ step: "service-owner", outcome: "fix", consent: "takeover", agentsUnknown: true, agents: [], owner: { kind: "cli" }, found: "A command-line install of Cotal runs the background service.", change: "Use this app for the background service. Any agents it runs stop." }] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    assert.equal(a.node("repair-consent").textContent, "The background service is now run by a command-line install of Cotal. Repair moves it to this app, so that copy stops running it. Your spaces and sign-in stay as they are. Cotal could not list the agents it runs, so any agents it runs stop and don't start again by themselves.");
  } finally { a.dom.window.close(); }
});

test("finding 8: after applying, one line says what was fixed and only what still needs the person is listed, each with its button", async () => {
  const left = { step: "spaces", outcome: "fix", spaces: ["team"], found: "1 space has stopped on this computer.", change: "Start those spaces again." };
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [stoppedService] }, repairApply: { repaired: false, remaining: [left], steps: [{ step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." }, { ...stoppedService, changed: "The background service was started." }] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    await a.click("repair-apply");
    assert.equal(a.node("repair-title").textContent, "The background service was started.");
    const rows = [...a.node("repair-steps").children].map(li => li.textContent);
    assert.deepEqual(rows, ["1 space has stopped on this computer.Repair again"], "no done step, no step that was already fine, no grey sentence");
    assert.equal(a.node("notice").hidden, true, "no boxed sentence repeats the line");
    assert.equal(a.node("repair-cancel").hidden, true, "no Cancel once finished");
    assert.equal(a.node("repair-apply").textContent, "Home");
  } finally { a.dom.window.close(); }
});

test("global Repair reports a failed removal returned by the daemon", async () => {
  const step = { step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space: "team", disconnected: true,
    found: "An old copy of this computer's agent host is still registered in team.", change: "Remove the old registration. This space stays disconnected from this computer." };
  const { plan, applied, space } = process.env.GLOBAL_REPAIR_FIXTURE ? JSON.parse(readFileSync(process.env.GLOBAL_REPAIR_FIXTURE, "utf8")) : {
    plan: { digest: DIGEST, steps: [step] }, space: "team", applied: { repaired: false, remaining: [step], steps: [
      { ...step, failed: "Repair could not remove the old registration.", failureReason: "authority", detail: "Manager cleanup store identity changed: /home/person/.cotal/store.id" },
    ] },
  };
  const a = await app({ installed: true, connected: true, repairPlan: plan, repairApply: applied });
  try {
    await a.emit("desktop-open-repair");
    assert.ok(a.node("repair-consent").textContent?.includes(space));
    await a.click("repair-apply");
    assert.equal(a.node("repair-title").textContent, "Repair stopped at a step it couldn't finish.");
    assert.ok(a.node("repair-steps").textContent?.includes(space));
    assert.match(a.node("repair-steps").textContent ?? "", /Repair could not remove the old registration/);
    assert.match(a.node("repair-steps").textContent ?? "", /Cotal couldn't confirm that registration belongs to this computer, so it left it in place\./);
    assert.doesNotMatch(a.node("refusal-detail").textContent ?? "", /store\.id|cotal endpoint/);
  } finally { a.dom.window.close(); }
});

test("Repair on the unfinished result opens a fresh scoped disconnect plan", async () => {
  const step = { step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space: "team", disconnected: true,
    found: "An old copy of this computer's agent host is still registered in team.", change: "Remove the old registration." };
  const { plan, applied, followUp, space } = process.env.UNFINISHED_REPAIR_FIXTURE ? JSON.parse(readFileSync(process.env.UNFINISHED_REPAIR_FIXTURE, "utf8")) : {
    plan: { digest: DIGEST, steps: [step] }, space: "team", applied: { repaired: false, steps: [{ ...step, failed: "Repair could not finish this step.", failureReason: "unfinished" }] },
    followUp: { digest: "b".repeat(64), steps: [{ ...step, finishDisconnect: true, found: "Removing team from this computer didn't finish.", change: "Finish disconnecting this space from this computer." }] },
  };
  const a = await app({ installed: true, connected: true, repairPlan: plan, repairApply: applied,
    serviceControl: request => request.op === "repair-plan" && request.space === space ? followUp : undefined });
  try {
    await a.emit("desktop-open-repair");
    await a.click("repair-apply");
    const button = a.node("repair-steps").querySelector("button");
    assert.equal(button?.textContent, "Repair");
    const failure = `Cotal removed the old registration in ${space}, but couldn't finish disconnecting the space.`;
    assert.equal(button?.previousElementSibling?.textContent, failure);
    assert.equal(a.node("repair-apply").textContent, "Home");
    button!.click(); await settle();
    assert.equal(a.calls.filter(request => request.op === "repair-plan").at(-1)?.space, space);
    assert.equal(a.node("repair-apply").textContent, "Repair");
    assert.match(a.node("repair-consent").textContent ?? "", /Repair finishes disconnecting/);
  } finally { a.dom.window.close(); }
});

test("finding 9: a step that fails shows where Repair stopped, keeps the service's words in Details, and does not offer the same plan as new", async () => {
  const move = { step: "service-owner", outcome: "fix", consent: "takeover", agents: [], owner: { kind: "cli" }, found: "A command-line install of Cotal runs the background service.", change: "Use this app for the background service." };
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [move, stoppedService] }, repairApply: { repaired: false, steps: [{ ...move, failed: "This app's service did not start, so the other copy of Cotal runs the background service again. The agents it ran stopped and do not start again by themselves.", detail: "this installation's background service did not start (it did not answer within 60s)" }, stoppedService] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    await a.click("repair-apply");
    const rows = [...a.node("repair-steps").children];
    assert.equal(rows.length, 1, "steps after the failure did not run and are not listed as done");
    assert.equal(rows[0]!.getAttribute("data-outcome"), "failed");
    assert.match(rows[0]!.textContent ?? "", /The agents it ran stopped and do not start again by themselves\./);
    assert.equal(a.node("repair-title").textContent, "Repair stopped at a step it couldn't finish.");
    assert.equal(a.node("repair-cancel").hidden, true, "no Cancel once finished");
    assert.match(a.node("refusal-detail").textContent ?? "", /did not answer within 60s/);
    await a.click("repair-apply");
    await a.emit("desktop-open-repair");
    assert.equal(a.node("notice").textContent, "Repair tried this and could not finish. Details shows what the background service said.");
  } finally { a.dom.window.close(); }
});

test("W3: a service Repair can't verify offers one button that downloads the installer, never Repair again", async () => {
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [{ step: "service-owner", outcome: "cannot", action: "reinstall", found: "Cotal can't confirm the background service on this computer is the one it set up, so Repair won't change it. Download Cotal and install it again to replace the service." }] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    assert.equal(a.node("repair-apply").textContent, "Download installer");
    const before = a.calls.length, opened = a.urls.length;
    await a.click("repair-apply");
    assert.equal(a.calls.slice(before).filter(call => call.op === "repair-plan" || call.op === "repair-apply").length, 0, "no Repair loop");
    assert.equal(a.urls.length - opened, 1, "the installer page opens");
  } finally { a.dom.window.close(); }
});

test("Repair from a temporary copy offers one Move to Applications button, never Repair or a takeover", async () => {
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [{ step: "service-owner", outcome: "cannot", action: "move", found: "This copy is running from a disk image or a temporary App Translocation folder, so Repair won't set up its background service. Move Cotal to Applications, then repair again from there." }] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    assert.equal(a.node("repair-apply").textContent, "Move to Applications");
    const before = a.calls.length;
    await a.click("repair-apply");
    assert.equal(a.calls.slice(before).filter(call => call.op === "repair-plan" || call.op === "repair-apply").length, 0, "no Repair loop, nothing applied");
    assert.equal(a.nativeCalls.filter(call => call === "move_to_applications").length, 1, "the one move command");
  } finally { a.dom.window.close(); }
});

test("Repair from a temporary copy with other steps to fix applies them, then leaves Move to Applications as the row's one button", async () => {
  const move = { step: "service-owner", outcome: "cannot", action: "move", found: "This copy is running from a disk image or a temporary App Translocation folder, so Repair won't set up its background service. Move Cotal to Applications, then repair again from there." };
  const apps = { step: "agent-apps", outcome: "fix", found: "The background service has not found your agent apps.", change: "Let the background service find your agent apps." };
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [move, apps] }, repairApply: { steps: [move, { ...apps, changed: "The background service found your agent apps." }], repaired: false, remaining: [move] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    assert.equal(a.node("repair-apply").textContent, "Repair", "the other step is fixed first");
    await a.click("repair-apply");
    const rows = [...a.node("repair-steps").querySelectorAll("li")];
    assert.equal(rows.length, 1, "only the move is left");
    const button = rows[0]!.querySelector("button")!;
    assert.equal(button.textContent, "Move to Applications", "after applying, the move is still the one step");
    button.click(); await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(a.nativeCalls.filter(call => call === "move_to_applications").length, 1);
  } finally { a.dom.window.close(); }
});

test("W6: one approval names every change it approves", async () => {
  const move = { step: "service-owner", outcome: "fix", consent: "takeover", agents: [], owner: { kind: "app" }, found: "Another copy of the Cotal app runs the background service.", change: "Use this app for the background service." };
  const left = { step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space: "research", disconnected: true, found: "An old copy of this computer's agent host is still registered in research.", change: "Remove the old registration. This space stays disconnected from this computer." };
  const hosted = { step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space: "team", found: "An old copy of this computer's agent host is still registered in team.", change: "Remove the old registration and start the agent host again." };
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [move, left, hosted] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    assert.equal(a.node("repair-consent").textContent, "The background service is now run by another copy of the Cotal app. Repair moves it to this app, so that copy stops running it. Your spaces and sign-in stay as they are. Repair also removes this computer's old agent host registration in team and starts its agent host again, and in research, which stays disconnected from this computer. If an older copy still answers there, Repair leaves it alone.");
  } finally { a.dom.window.close(); }
});

test("W8: after a move rolls back, the same plan is not offered again; the button is Done", async () => {
  const move = { step: "service-owner", outcome: "fix", consent: "takeover", agents: [], owner: { kind: "cli" }, found: "A command-line install of Cotal runs the background service.", change: "Use this app for the background service." };
  const a = await app({ installed: true, connected: true, repairPlan: { digest: DIGEST, steps: [move] }, repairApply: { repaired: false, steps: [{ ...move, failed: "This app's service didn't start, so the other copy of Cotal runs the background service again. The agents it ran stopped and don't start again by themselves. Keep using the other copy for now, and update this app before trying again.", detail: "x" }] } });
  try {
    await a.click("login"); await a.login();
    await a.emit("desktop-open-repair");
    await a.click("repair-apply");
    await a.click("repair-apply");
    await a.emit("desktop-open-repair");
    assert.equal(a.node("repair-apply").textContent, "Done", "the failed plan's apply button is not offered again unchanged");
    const before = a.calls.length;
    await a.click("repair-apply");
    assert.equal(a.calls.slice(before).filter(call => call.op === "repair-apply").length, 0);
  } finally { a.dom.window.close(); }
});

test("another installation's service offers Repair, which names the agent that stops and moves the service after one approval", async () => {
  const a = await app({ installed: true, recovery: true });
  try {
    await a.click("login"); await a.login();
    await a.finishOwnership();
    assert.equal(a.node("connection-title").textContent, "Another copy of Cotal runs the background service");
    assert.equal(a.node("connection-description").textContent, "Repair can move it to this app. Your spaces and sign-in stay as they are.");
    assert.equal(a.node("recover").textContent, "Repair");
    assert.doesNotMatch(a.node("refusal-detail").textContent ?? "", /`|cotal\s|\/usr\//, "Details names no command and no path");
    const before = a.calls.length;
    await a.click("recover");
    assert.deepEqual(a.calls.slice(before).map(call => call.op), ["repair-plan", "about"], "opening Repair changes nothing");
    assert.equal(a.node("repair-consent").textContent, "The background service is now run by a command-line install of Cotal. Repair moves it to this app, so that copy stops running it. Your spaces and sign-in stay as they are. This agent stops and doesn't start again by itself:");
    assert.equal(a.node("repair-agents").textContent, "reviewer (Claude Code) in team");
    assert.equal(a.node("repair-apply").textContent, "Use this app");
    await a.click("repair-apply");
    const applied = a.calls.filter(call => call.op === "repair-apply");
    assert.equal(applied.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(applied[0])), { op: "repair-apply", digest: "d".repeat(64), consent: ["takeover"] });
    assert.equal(a.node("repair-title").textContent, "This app now runs the background service. 1 space was kept.");
    assert.equal(a.node("repair-steps").children.length, 0, "nothing is left, so nothing is listed");
    await a.click("repair-apply");
    assert.equal(a.node("repair-panel").hidden, true);
    assert.equal(a.node("recovery-panel").hidden, true, "the post-repair ownership observation clears the offer");
  } finally { a.dom.window.close(); }
});

test("a service start that does not answer within 15 seconds offers Repair, which starts it, and the card clears when the service answers", async () => {
  const reason = "the native daemon source names another installation; startup refused";
  const expectedDetail = `DEPENDENCY_UNAVAILABLE (NOT_ANSWERING)\nCotal asked the background service on this computer to start, and it did not answer within 15 seconds. It refused to start: ${reason}\nNext: choose Repair.`;
  const a = await app({ installed: true });
  try {
    await a.click("login"); await a.login();
    await a.stopByYou();
    await a.tick();
    assert.equal(a.node("connection-title").textContent, "The background service is stopped");
    assert.equal(a.node("recover").textContent, "Start service");
    a.options.installNotAnswering = reason;
    await a.click("recover");
    assert.equal(a.node("connection-title").textContent, "The background service has not started");
    assert.equal(a.node("connection-description").textContent, "Cotal asked the background service on this computer to start, and it has not answered. Repair checks why and fixes what it can.");
    assert.equal(a.node("recover").textContent, "Repair");
    assert.equal(a.node("details").hidden, false);
    assert.equal(a.node("refusal-detail").textContent, expectedDetail);

    // A background poll that still observes NOT_RUNNING keeps the card and Details.
    await a.tick();
    assert.equal(a.node("connection-title").textContent, "The background service has not started");
    assert.equal(a.node("recover").textContent, "Repair");
    assert.equal(a.node("refusal-detail").textContent, expectedDetail);

    // Repair reads its plan first and changes nothing until the person approves it.
    const beforeRepair = a.calls.length;
    await a.click("recover");
    assert.deepEqual(a.calls.slice(beforeRepair).map(call => call.op), ["repair-plan", "about"]);
    assert.equal(a.node("repair-panel").hidden, false);
    assert.equal(a.node("recovery-panel").hidden, true);
    assert.equal(a.node("repair-apply").textContent, "Repair");
    assert.match(a.node("repair-steps").textContent ?? "", /The background service is not running\.Start the background service\./);

    // Approving runs exactly that plan; the service answers and the window returns to normal.
    await a.click("repair-apply");
    const applied = a.calls.filter(call => call.op === "repair-apply");
    assert.equal(applied.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(applied[0])), { op: "repair-apply", digest: "d".repeat(64), consent: [] });
    assert.equal(a.node("repair-apply").textContent, "Home");
    await a.click("repair-apply");
    assert.equal(a.node("repair-panel").hidden, true);
    assert.equal(a.node("connection-title").textContent, "Welcome to Cotal");
    assert.equal(a.node("recovery-panel").hidden, true);
    assert.equal(a.node("details").hidden, true);
  } finally { a.dom.window.close(); }
});

test("another provider failure does not block successful sign-in", async () => {
  const a = await app({ installed: true, otherProviderFailed: true });
  try {
    await a.click("login"); await a.login();
    assert.notEqual(a.node("connection-title").textContent, "That didn't finish");
    assert.match(a.node("notice").textContent ?? "", /hack\.cotal\.ai/);
  } finally { a.dom.window.close(); }
});

test("an account switch signs in without a notice when every previous credential file was deleted", async () => {
  const a = await app({ installed: true, switched: true });
  try {
    await a.click("login"); await a.login();
    assert.notEqual(a.node("connection-title").textContent, "That didn't finish");
    assert.equal(a.node("notice").textContent, "");
  } finally { a.dom.window.close(); }
});

test("an account switch that kept credential files stays signed in and shows an informational notice", async () => {
  const kept = [{ space: "old-team", path: "/Users/me/.cotal/catalog/abc/old-team/.cotal/auth/space.6f6c64/sentinel.creds", reason: "EACCES" }];
  const a = await app({ installed: true, credentialsKept: kept });
  try {
    await a.click("login"); await a.login();
    assert.notEqual(a.node("connection-title").textContent, "That didn't finish", "the switched account is kept");
    assert.equal(a.calls.filter(r => r.op === "spaces").length > 0, true, "it continues to the new account's spaces");
    assert.equal(a.node("notice").textContent, "Cotal left a few files from your previous account in place, because it couldn't confirm they were its own.");
    assert.equal(a.node("notice").classList.contains("error"), false);
  } finally { a.dom.window.close(); }
});

for (const option of ["ownProviderFailed", "oldDaemon"] as const) test(`${option} keeps sign-in refresh blocking`, async () => {
  const a = await app({ installed: true, [option]: true });
  try {
    await a.click("login"); await a.login();
    assert.equal(a.node("connection-title").textContent, "That didn't finish");
    assert.match(a.node("refusal-detail").textContent ?? "", option === "ownProviderFailed" ? /cotal\.cloud/ : /Some space catalogs/);
  } finally { a.dom.window.close(); }
});

test("Home closes the chooser and the tray dashboard retains the verified target while hidden polling continues", async () => {
  const a = await app({ installed: true, connected: true });
  try {
    await a.click("another-space");
    await a.emit("desktop-open-settings");
    assert.equal(a.node("view-settings").getAttribute("aria-selected"), "true");
    assert.equal(a.node("settings-panel").hidden, false);
    await a.click("view-connection");
    assert.equal(a.node("connection-view").hidden, false);
    assert.equal(a.node("space-panel").hidden, true);
    assert.equal(a.node("connected-spaces").hidden, false);
    assert.equal(a.node("connection-title").textContent, "This computer is connected");
    await a.emit("desktop-open-dashboard");
    assert.match(a.urls.at(-1)!, /\/machines\?space=sp_team&machine=instance$/);
    Object.defineProperty(a.doc, "hidden", { configurable: true, value: true });
    const before = a.calls.filter(r => r.op === "status").length;
    await a.tick();
    assert.equal(a.calls.filter(r => r.op === "status").length, before, "status-watch replaces periodic status polling");
    assert.equal(a.calls.filter(r => r.op === "status-watch").length, 1);
  } finally { a.dom.window.close(); }
});

test("the tray uses only the current catalog address, even when Home retains a connected row", async () => {
  const options = { installed: true, connected: true, count: 1 };
  const a = await app(options);
  try {
    const url = new URL("/machines?space=sp_team&machine=instance", COTAL_CLOUD_IDP).href;
    await a.emit("desktop-open-dashboard");
    assert.deepEqual(a.urls, [url]);
    for (const count of [0, 1]) {
      options.count = count;
      await a.click("another-space");
      await a.click("change-space");
      const row = a.doc.querySelector<HTMLElement>('#connected-spaces [data-space="team"]');
      assert.ok(row && !row.closest("[hidden]"));
      assert.match(row.textContent!, /My team/);
      await a.emit("desktop-open-dashboard");
      if (!count) {
        assert.deepEqual(a.urls, [url], "no old address after the catalog drops this space");
        assert.equal(a.node("connection-view").hidden, false);
        assert.equal(a.node("notice").textContent, "Cotal can’t open the dashboard until this space is connected. Its row says what it’s waiting for.");
      }
    }
    assert.deepEqual(a.urls, [url, url], "the target is usable again after a fresh catalog read");
    assert.equal(a.calls.filter(r => ["setup", "space-intent", "service-disconnect"].includes(r.op)).length, 0);
  } finally { a.dom.window.close(); }
});

test("tray Settings before setup preserves explicit onboarding consent", async () => {
  const a = await app();
  try {
    await a.emit("desktop-open-settings");
    assert.equal(a.node("connection-title").textContent, "Welcome to Cotal");
    assert.ok(!a.calls.some(r => ["install", "login", "setup"].includes(r.op)));
  } finally { a.dom.window.close(); }
});

test("first open is a neutral Cloud-default welcome and sign-in is an explicit action", async () => {
  const a = await app();
  try {
    assert.equal(a.node("connection-title").textContent, "Welcome to Cotal");
    assert.equal(a.node("notice").hidden, true); assert.equal(a.node("details").hidden, true);
    assert.equal(a.node("login").textContent, "Continue with Cotal Cloud");
    assert.equal(a.node<HTMLInputElement>("provider").value, COTAL_CLOUD_IDP);
    assert.equal(a.node("custom-host").hidden, true);
    assert.ok(!a.calls.some(r => ["install", "login", "setup"].includes(r.op)));
    assert.match(a.node("connection-description").textContent!, /operating-system user/);
    assert.equal(a.node("machine-details").textContent, "macOS · Apple silicon · 36 GB");
    await a.click("other-host"); assert.equal(a.node("custom-host").hidden, false);
    assert.equal(a.node<HTMLInputElement>("provider").value, "");
  } finally { a.dom.window.close(); }
});

test("returning to Cotal Cloud sends Continue to the Cloud sign-in", async () => {
  const a = await app();
  try {
    await a.click("other-host");
    await a.click("cloud-host");
    await a.click("login");
    assert.equal(a.calls.find(request => request.op === "login")?.idp, COTAL_CLOUD_IDP, "Continue sends the Cloud sign-in after returning from another host");
  } finally { a.dom.window.close(); }
});

test("legacy computer account without a selected space retains its provider on sign-in again", async () => {
  const provider = "https://cloud.cotal.ai/api/auth";
  const a = await app({ installed: true, count: 0, account: { idpUrl: provider, sub: "legacy-user", mode: "sign-in-required", hostSupport: "supported", spaces: [] } });
  try {
    await a.click("sign-in-again");
    assert.equal(a.calls.find(r => r.op === "login")?.idp, provider);
    assert.equal(a.node<HTMLInputElement>("provider").value, provider);
    assert.equal(a.node("custom-host").hidden, true);
    assert.match(a.node("settings-account").textContent ?? "", /Cotal Cloud, cloud\.cotal\.ai/);
  } finally { a.dom.window.close(); }
});

for (const source of ["typed host", "onboarding link", "typed host with saved legacy account"] as const) {
  test(`denied sign-in retry preserves ${source}`, async () => {
    const provider = "https://example.com/api/auth";
    const a = await app({
      installed: true, count: 0, loginReason: "denied",
      ...(source === "onboarding link" ? { link: `cotal://connect?idp=${encodeURIComponent(provider)}` } : {}),
      ...(source === "typed host with saved legacy account" ? { account: { idpUrl: "https://cloud.cotal.ai/api/auth", sub: "legacy-user", mode: "sign-in-required", hostSupport: "supported", spaces: [] } } : {}),
    });
    try {
      if (source === "typed host with saved legacy account") {
        await a.click("sign-in-again"); await a.login();
        await a.click("retry-login");
      }
      if (source !== "onboarding link") {
        await a.click("other-host");
        a.node<HTMLInputElement>("provider").value = provider;
      }
      await a.click("login"); await a.login();
      assert.equal(a.node("recovery-panel").hidden, false);
      assert.match(a.node("refusal-detail").textContent ?? "", /denied/);
      const loginsBeforeRetry = a.calls.filter(r => r.op === "login").length;
      await a.click("recover");
      const logins = a.calls.filter(r => r.op === "login");
      assert.equal(logins.length, loginsBeforeRetry + 1);
      assert.deepEqual(logins.slice(-2).map(r => r.idp), [provider, provider]);
      assert.equal(a.node<HTMLInputElement>("provider").value, provider);
      await a.login();
    } finally { a.dom.window.close(); }
  });
}

for (const provider of [COTAL_CLOUD_IDP, "https://cloud.cotal.ai/api/auth"]) {
  test(`Cloud retry sign-in keeps the custom host form hidden for ${provider}`, async () => {
    const a = await app({ installed: true, provider });
    try {
      await a.click("retry-login");
      assert.equal(a.node<HTMLInputElement>("provider").value, provider);
      assert.equal(a.node("custom-host").hidden, true);
    } finally { a.dom.window.close(); }
  });
}

for (const browserFailureAt of [1, 2]) {
  test(`browser open failure on attempt ${browserFailureAt} keeps device approval usable`, async () => {
    const a = await app({ installed: true, browserFailureAt });
    try {
      await a.click("login");
      if (browserFailureAt === 2) await a.click("open-approval");
      assert.equal(a.urls.length, browserFailureAt);
      assert.equal(a.node("sign-in-panel").hidden, false, "browser failure must not hide the pending approval");
      assert.equal(a.node("approval").hidden, false);
      assert.equal(a.node("approval-code").textContent, "ABCD");
      assert.match(a.node("approval-expiry").textContent!, /^Expires in /);
      assert.equal(a.node("approval-browser-help").hidden, false);
      assert.equal(a.node("approval-link").textContent, a.urls[0]);
      assert.equal(a.node("recovery-panel").hidden, true);
      await a.click("copy-link");
      assert.equal(a.copied(), a.urls[0]);
      assert.equal(a.node("copy-link-status").textContent, "Approval link copied.");
      a.advance(1000);
      assert.equal(a.node("approval-expiry").textContent, "Expires in 9:40");
      await a.login();
      assert.equal(a.node("connect-panel").hidden, false);
      assert.equal(a.node("approval").hidden, true);
      assert.equal(a.calls.filter(r => r.op === "login").length, 1);
    } finally { a.dom.window.close(); }
  });
}

test("a clipboard failure leaves the approval link selectable until its code expires", async () => {
  const a = await app({ installed: true, browserFailureAt: 1, copyFailure: true, loginReason: "expired" });
  try {
    await a.click("login"); await a.click("copy-link");
    assert.equal(a.node("copy-link-status").textContent, "The link could not be copied. Select the link and copy it manually.");
    assert.equal(a.node("approval-link").textContent, a.urls[0]);
    assert.equal(a.node("sign-in-panel").hidden, false);
    a.advance(581000);
    assert.equal(a.node("connection-title").textContent, "Your code has expired");
    assert.equal(a.node<HTMLButtonElement>("copy-link").disabled, true);
    assert.equal(a.node<HTMLButtonElement>("open-approval").disabled, true);
    await a.login();
    assert.equal(a.node("approval-link").textContent, "");
  } finally { a.dom.window.close(); }
});

for (const signedIn of [true, false]) test(`a cold-start space link while ${signedIn ? "signed in" : "signed out"}`, async () => {
  const link = `cotal://connect?idp=${encodeURIComponent(COTAL_CLOUD_IDP)}&space=sp_other`;
  const account = signedIn ? { idpUrl: COTAL_CLOUD_IDP, mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] } : undefined;
  const a = await app({ installed: true, connected: signedIn, count: 2, account, link });
  try {
    assert.equal(a.calls.some(request => request.op === "login" || request.op === "setup"), false);
    assert.equal(a.node("link-context").hidden, signedIn);
    if (signedIn) {
      assert.equal(a.node<HTMLSelectElement>("space").value, "other");
      assert.equal(a.node("space-panel").hidden, false);
      assert.equal(a.node<HTMLButtonElement>("connect").disabled, false);
      assert.equal(a.node("connect").textContent, "Add to Other team");
    } else {
      assert.equal(a.node("sign-in-panel").hidden, false);
      assert.match(a.node("link-context").textContent ?? "", /Sign in below to continue\./);
    }
  } finally { a.dom.window.close(); }
});

for (const target of ["sp_other", "missing_space"]) test(`a signed-in space link gives a visible result for ${target}`, async () => {
  const account = { idpUrl: COTAL_CLOUD_IDP, mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] };
  const a = await app({ installed: true, connected: true, count: 2, account });
  try {
    await a.emit("deep-link://new-url", [`cotal://connect?idp=${encodeURIComponent(COTAL_CLOUD_IDP)}&space=${target}`]);
    assert.equal(a.calls.some(request => request.op === "login" || request.op === "setup"), false);
    if (target === "sp_other") {
      assert.equal(a.node<HTMLSelectElement>("space").value, "other");
      assert.equal(a.node("add-space-panel").hidden, false);
      assert.equal(a.node("connect").textContent, "Add to Other team");
      await a.click("connect");
      assert.ok(a.calls.some(request => request.op === "setup" && request.space === "other"));
    } else {
      assert.equal(a.node("notice").hidden, false);
      assert.equal(a.node("notice").textContent, "The requested space is not available to this account. Ask its owner for access, then open the link again.");
    }
  } finally { a.dom.window.close(); }
});

test("linked first run needs sign-in approval then connect, with one panel and structured progress", async () => {
  const a = await app({ link: `cotal://connect?idp=${encodeURIComponent(COTAL_CLOUD_IDP)}&space=sp_team`, count: 2 });
  try {
    assert.ok(a.node("link-context").textContent!.includes(`your account at ${new URL(COTAL_CLOUD_IDP).host}`));
    assert.equal(a.node("notice").hidden, true);
    await a.click("login");
    assert.equal(a.calls.filter(r => r.op === "install").length, 1);
    assert.equal(a.node("approval").hidden, false); assert.equal(a.node("approval-code").textContent, "ABCD");
    assert.equal(a.node("space-panel").hidden, true); assert.equal(a.node("connect-panel").hidden, true);
    assert.equal(a.doc.querySelector('[data-stage="welcome"]')!.getAttribute("data-state"), "done");
    assert.equal(a.urls.length, 1);
    await a.login();
    assert.equal(a.node("sign-in-panel").hidden, true); assert.equal(a.node("space-panel").hidden, true);
    assert.equal(a.node("connect-panel").hidden, false); assert.equal(a.node<HTMLSelectElement>("space").value, "team");
    assert.equal(a.node("link-context").hidden, true);
    assert.equal(a.node<HTMLButtonElement>("connect").disabled, false);
    await a.click("connect");
    assert.equal(a.node("connect-panel").hidden, true);
    assert.deepEqual([...a.doc.querySelectorAll<HTMLElement>("#setup-progress li")].map(li => li.dataset.state), ["done", "done", "running", "waiting", "waiting"]);
    assert.equal(a.node<HTMLDetailsElement>("details").open, false);
    assert.match(a.node("setup-lines").textContent!, /opaque diagnostic/);
    assert.deepEqual([...a.doc.querySelectorAll("#setup-lines li")].map(li => li.textContent).slice(-1), ["Still waiting for the sign-in provider (10 s)."]);
    assert.doesNotMatch(a.node("setup-progress").textContent!, /opaque diagnostic/);
    await a.setup();
    assert.equal(a.node("connection-title").textContent, "This computer is connected");
    assert.equal(a.node("connected-panel").hidden, false); assert.equal(a.node("sign-in-panel").hidden, true);
    assert.equal(a.node("space-panel").hidden, true); assert.equal(a.node("notice").hidden, true);
    assert.equal(a.node<HTMLButtonElement>("dashboard").disabled, false);
    await a.click("dashboard"); assert.equal(a.urls.at(-1), new URL("/machines?space=sp_team&machine=instance", COTAL_CLOUD_IDP).href);
    assert.equal(a.calls.filter(r => r.op === "setup").length, 1);
    await a.click("another-space"); assert.equal(a.node("space-panel").hidden, false);
  } finally { a.dom.window.close(); }
});

test("unlinked accounts choose among spaces but skip a single space", async () => {
  for (const count of [1, 2]) {
    const a = await app({ count });
    try {
      await a.click("login"); await a.login();
      assert.equal(a.node("space-panel").hidden, count === 1);
      assert.equal(a.node("connect-panel").hidden, false);
      assert.equal(a.calls.filter(r => r.op === "setup").length, 0);
      if (count === 2) {
        a.node<HTMLSelectElement>("space").value = "other";
        a.node("space").dispatchEvent(new a.dom.window.Event("change")); await settle();
        assert.equal(a.node("connect").closest("[hidden]"), null);
        assert.equal(a.node<HTMLButtonElement>("connect").disabled, false);
        assert.equal(a.calls.filter(r => r.op === "setup").length, 0, "choosing a space is not consent to connect");
      }
    } finally { a.dom.window.close(); }
  }
});

test("a blank space label shows the space id", async () => {
  const a = await app({ installed: true, connected: true, label: " " });
  try {
    assert.equal(a.doc.querySelector('[data-testid="connected-space-row"] strong')?.textContent, "team");
    assert.equal(a.doc.querySelector('#space option[value="team"]')?.textContent, "team");
  } finally { a.dom.window.close(); }
  const kept = await app({ installed: true, connected: true, label: " ada" });
  try {
    assert.equal(kept.doc.querySelector('[data-testid="connected-space-row"] strong')?.textContent, " ada");
  } finally { kept.dom.window.close(); }
  const chip = await app({ installed: true, connected: true, kind: " " });
  try {
    assert.equal(chip.doc.querySelector('[data-testid="connected-space-row"] .space-kind')?.textContent, "Space");
  } finally { chip.dom.window.close(); }
  const named = await app({ installed: true, connected: true, kind: " ada" });
  try {
    assert.equal(named.doc.querySelector('[data-testid="connected-space-row"] .space-kind')?.textContent, "Ada");
  } finally { named.dom.window.close(); }
});

test("a blank account label shows only the provider", async () => {
  const a = await app({ installed: true, connected: true, account: { label: " ", sub: "user-1" } });
  try {
    await a.click("view-settings");
    assert.equal(a.node("settings-account").textContent, "Cotal Cloud, cotal.cloud");
  } finally { a.dom.window.close(); }
  const kept = await app({ installed: true, connected: true, account: { label: " ada", sub: "user-1" } });
  try {
    await kept.click("view-settings");
    assert.equal(kept.node("settings-account").textContent, "Cotal Cloud, cotal.cloud ·  ada");
  } finally { kept.dom.window.close(); }
});

test("later open shows connection and secondary controls, never sign-in or space forms", async () => {
  const a = await app({ installed: true, connected: true, count: 2 });
  try {
    const startup = a.node("autostart");
    assert.equal(a.node("connection-title").textContent, "This computer is connected");
    assert.equal(a.node("connected-panel").hidden, false);
    assert.ok(startup.closest("[hidden]"));
    await a.click("view-settings");
    assert.equal(a.node("settings-panel").hidden, false);
    assert.equal(startup.closest("#settings-startup"), a.node("settings-startup"));
    assert.equal(startup.closest("[hidden]"), null);
    await a.click("view-connection");
    assert.ok(startup.closest("[hidden]"));
    assert.equal(a.node("sign-in-panel").hidden, true); assert.equal(a.node("space-panel").hidden, true);
    assert.ok(a.doc.querySelector(".app.later-open"));
    await a.click("another-space"); assert.equal(a.node("space-panel").hidden, false);
    await a.click("change-space"); assert.equal(a.node("connected-panel").hidden, false);
    assert.equal(a.node("space-panel").hidden, true);
    assert.equal(a.doc.activeElement, a.node("another-space"));
    assert.equal(a.node("sign-in-panel").hidden, true);
    assert.equal(a.node("sign-in-again").hidden, true);
  } finally { a.dom.window.close(); }
});

test("personal space is selected without a chooser and still requires consent", async () => {
  const a = await app({ count: 2, personal: true });
  try {
    await a.click("login"); await a.login();
    assert.equal(a.node<HTMLSelectElement>("space").value, "team");
    assert.equal(a.node("space-panel").hidden, true);
    assert.equal(a.node("selected-space").hidden, true);
    assert.equal(a.node("connection-description").closest("[hidden]"), null);
    assert.match(a.node("connection-description").textContent!, /your personal space, My team/);
    assert.equal(a.calls.filter(r => r.op === "setup").length, 0);
  } finally { a.dom.window.close(); }
});

test("Add to another space refreshes the catalog before claiming all spaces are connected", async () => {
  const options = { installed: true, connected: true, count: 1 };
  const a = await app(options);
  try {
    const select = a.node<HTMLSelectElement>("space");
    assert.equal(select.querySelector('[value="other"]'), null);
    options.count = 2; // The account gained a space since Desktop first read it.
    const start = a.calls.length;
    await a.click("another-space");
    assert.equal(a.calls.slice(start).filter(r => r.op === "spaces" && r.refresh === true).length, 1);
    assert.equal(select.querySelector<HTMLOptionElement>('[value="other"]')?.disabled, false);
    assert.equal(select.querySelector<HTMLOptionElement>('[value="team"]')?.disabled, true);
    assert.equal(select.value, "");
    assert.equal(a.node("space-panel").hidden, false);
    assert.equal(a.node("no-other-spaces").textContent, "");
    assert.equal(a.calls.slice(start).some(r => r.op === "setup" || r.op === "service-disconnect"), false);
  } finally { a.dom.window.close(); }
});

test("Add to another space offers a retry instead of an all-connected verdict after refresh fails", async () => {
  const options = { installed: true, connected: true, ownProviderFailed: true, count: 1 };
  const a = await app(options);
  try {
    await a.click("another-space");
    assert.doesNotMatch(a.node("no-other-spaces").textContent!, /Every space/);
    assert.equal(a.node("sync").closest("[hidden]"), null);
    assert.match(a.node("no-other-spaces").textContent!, /could not.*refresh|could not.*check/i);
    options.ownProviderFailed = false; options.count = 2;
    await a.click("sync");
    assert.equal(a.node<HTMLSelectElement>("space").querySelector<HTMLOptionElement>('[value="other"]')?.disabled, false);
    assert.equal(a.node("no-other-spaces").textContent, "");
    assert.equal(a.calls.some(r => r.op === "setup" || r.op === "service-disconnect"), false);
  } finally { a.dom.window.close(); }
});

test("an incomplete live space removal keeps its row", async () => {
  const { disconnected, repaired } = process.env.PARTIAL_REMOVAL_FIXTURE ? JSON.parse(readFileSync(process.env.PARTIAL_REMOVAL_FIXTURE, "utf8")) : {
    disconnected: { state: "local-state-error" }, repaired: { state: "disconnected" },
  };
  let attempts = 0;
  const a = await app({ installed: true, connected: true,
    serviceControl: request => request.op === "service-disconnect" ? (++attempts === 1 ? disconnected : repaired) : undefined });
  const row = () => a.doc.querySelector(':is(#connected-spaces, #review-spaces) [data-space="team"]');
  try {
    row()?.querySelector("button")?.click(); await settle();
    removeQuestion(a).part("remove")!.click(); await settle();
    assert.ok(a.calls.some(request => request.op === "service-disconnect"));
    assert.equal(row()?.parentElement?.id, "review-spaces");
    assert.equal(row()?.querySelectorAll("button").length, 1);
    assert.equal(row()?.querySelector("button")?.textContent, "Repair");
    row()?.querySelector("button")?.click(); await settle();
    assert.equal(attempts, 1, "Repair reads what could stop before it resumes removal");
    removeQuestion(a).part("remove")!.click(); await settle();
    assert.equal(attempts, 2);
    assert.equal(row(), null);
  } finally { a.dom.window.close(); }
});

test("a live spawn-scope refusal says which permission is missing, is Needs you, and its Check again starts the Manager", async () => {
  const { refused, started } = process.env.SPAWN_GRANT_FIXTURE ? JSON.parse(readFileSync(process.env.SPAWN_GRANT_FIXTURE, "utf8")) : {
    refused: { state: "refused", lastRefusal: "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status." },
    started: { state: "answering" },
  };
  const a = await app({ installed: true, serviceControl: request => request.op === "manager-start" ? started : undefined, account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: true, observed: "refused", lastRefusal: refused.lastRefusal },
  ] } }, [{ ...refused, space: "team" }]);
  try {
    assert.match(a.node("connected-spaces").textContent ?? "", /space owner needs to allow this computer to start agents in this space\. When they have, choose Check again\./i);
    const row = a.doc.querySelector('#connected-spaces [data-space="team"]');
    assert.equal(row?.querySelector(".space-word")?.textContent, "Needs you");
    assert.deepEqual([...row!.querySelectorAll("button")].map(button => button.textContent), ["Check again", "Remove"]);
    assert.equal(a.node("sidebar-status-word").textContent, "Needs you", "alone, no row is Working or Reconnecting");
    row?.querySelector("button")?.click(); await settle();
    assert.ok(a.calls.some(request => request.space === "team" && request.op === "manager-start"), "Check again sends the Manager start");
  } finally { a.dom.window.close(); }
});

test("Ready removes a space and adds another only after confirmation", async () => {
  const a = await app({ installed: true, connected: true, count: 2 });
  try {
    assert.equal(a.doc.querySelectorAll('[data-testid="connected-space-row"]').length, 1);
    (a.doc.querySelector('#connected-spaces button') as HTMLButtonElement).click(); await settle();
    removeQuestion(a).part("remove")!.click(); await settle();
    assert.equal(JSON.stringify(a.calls.filter(r => r.op === "service-disconnect")), JSON.stringify([{ op: "service-disconnect", space: "team", reviewed: { agents: [] } }]));
    assert.equal(a.doc.querySelectorAll('[data-testid="connected-space-row"]').length, 0);
    assert.equal(a.node("sidebar-status-word").textContent, "Needs you");
    assert.equal(a.node("sidebar-status-dot").dataset.tone, "problem");
    await a.click("another-space");
    a.node<HTMLSelectElement>("space").value = "other";
    a.node("space").dispatchEvent(new a.dom.window.Event("change")); await settle();
    assert.match(a.node("selected-space").textContent!, /People authorized in Other team/);
    assert.equal(a.calls.filter(r => r.op === "setup").length, 0);
    await a.click("connect"); assert.equal(a.calls.filter(r => r.op === "setup").at(-1)?.space, "other");
    await a.setup();
    assert.match(a.node("connected-spaces").textContent!, /Other team/);
  } finally { a.dom.window.close(); }
});

test("Open dashboard keeps the explicitly added account space without retargeting the tray", async () => {
  const a = await app({ installed: true, count: 2, connected: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] } });
  const destination = () => new URL(a.urls.at(-1)!);
  try {
    await a.click("dashboard"); assert.equal(destination().search, "");
    await a.click("another-space");
    const select = a.node<HTMLSelectElement>("space");
    assert.equal(select.querySelector<HTMLOptionElement>('[value="team"]')?.disabled, true);
    select.value = "other"; select.dispatchEvent(new a.dom.window.Event("change")); await settle();
    await a.click("connect"); await a.setup(); await a.push();
    assert.deepEqual(a.calls.filter(r => r.op === "setup").map(r => r.space), ["other"]);
    assert.equal(a.calls.some(r => r.op === "service-disconnect"), false);
    assert.deepEqual([...a.doc.querySelectorAll<HTMLElement>('[data-testid="connected-space-row"]')].filter(row => row.querySelector(".dot.connected")).map(row => row.dataset.space).sort(), ["other", "team"]);
    await a.click("dashboard"); assert.equal(destination().href, new URL("/machines?space=sp_other", COTAL_CLOUD_IDP).href);
    await a.emit("desktop-open-dashboard"); assert.equal(destination().search, "");
  } finally { a.dom.window.close(); }
});

for (const [label, expected] of [
  ["no space", "Connect this computer to a space first, then open the dashboard."],
  ["unconfirmed connection", "Cotal can’t open the dashboard until this space is connected. Its row says what it’s waiting for."],
  ["no dashboard page", "Cotal doesn’t know a dashboard page for this space."],
] as const) for (const from of ["tray", "button"] as const) test(`Open dashboard stays on Home with ${label} from the ${from}`, async () => {
  const options = { installed: true, connected: label === "no dashboard page", count: label === "no space" ? 0 : 1 };
  const a = await app({ ...options, serviceControl: request => label === "no dashboard page" && request.op === "spaces"
    ? { spaces: [{ space: "team", label: "My team", mode: "user", idp: COTAL_CLOUD_IDP }] } : undefined });
  try {
    if (from === "tray") {
      await a.emit("desktop-open-settings"); await a.emit("desktop-open-dashboard");
    } else {
      // Some refusal states hide the control. Dispatch its click as a press whose eligibility changed after paint.
      a.node<HTMLButtonElement>("dashboard").disabled = false;
      await a.click("dashboard");
    }
    assert.equal(a.node("connection-view").hidden, false, "Home stays visible for the dashboard explanation");
    assert.equal(a.node("settings-panel").hidden, true);
    assert.equal(a.node("notice").hidden, false);
    assert.equal(a.node("notice").textContent, expected);
    assert.equal(a.doc.activeElement, a.node("connection-title"));
    assert.deepEqual(a.urls, []);
  } finally { a.dom.window.close(); }
});

test("a release that waits for a restart is Reconnecting on its row until its Manager is confirmed, the row offers no Restart, and Settings keeps its Restart", async () => {
  const a = await app({ installed: true, connected: true, platform: "win32", account: { mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: true, observed: "connected", lastRefusal: "private diagnostic", windowsActivationDeferred: true },
  ] } });
  try {
    const row = a.doc.querySelector<HTMLElement>('#connected-spaces [data-space="team"]')!;
    assert.deepEqual([...row.querySelectorAll("button")].map(button => button.textContent), ["Remove"], "the row has no Restart button");
    assert.equal(row.querySelector(".space-word")?.textContent, "Reconnecting", "the marker alone is not a confirmed Manager");
    assert.equal(row.querySelector("small")?.textContent, "Cotal is updating this space. It connects again by itself.");
    assert.doesNotMatch(row.textContent ?? "", /takes effect|next time|background service starts|wait|agents keep running|Starting this space/i);
    await a.click("view-settings");
    await a.click("restart-service");
    assert.equal(a.node("service-manage-confirmation").hidden, false, "Settings still restarts the service, with its agent confirmation");
  } finally { a.dom.window.close(); }
});

test("a stale registration blocking removal offers Repair for that space", async () => {
  const reason = "Manager cleanup identity differs from its recorded instance";
  const step = { step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space: "team", disconnected: true,
    found: "An old copy of this computer's agent host is still registered in team.", change: "Remove the old registration. This space stays disconnected from this computer." };
  const account = { mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: false, observed: "not-requested", lastRefusal: "disconnect refused; inspect daemon status before retrying" },
  ] };
  const a = await app({ installed: true, account,
    repairPlan: { digest: DIGEST, steps: [step] }, repairApply: { repaired: true, remaining: [], steps: [{ ...step, changed: "The old registration in team was removed and the space stays disconnected from this computer." }] } },
    [{ space: "team", state: "refused", hostingIntent: false, lastRefusal: reason }]);
  try {
    const row = a.doc.querySelector('#review-spaces [data-space="team"]');
    assert.match(row?.textContent ?? "", /Removing this space from this computer didn't finish\. Choose Repair to finish it\./);
    const button = row?.querySelector("button");
    assert.equal(button?.textContent, "Repair");
    button!.click(); await settle();
    assert.equal(a.calls.filter(call => call.op === "repair-plan").at(-1)?.space, "team");
    await a.click("repair-apply");
    assert.equal(a.calls.filter(call => call.op === "repair-apply").at(-1)?.space, "team");
    assert.match(a.node("repair-title").textContent ?? "", /old registration in team was removed/);
  } finally { a.dom.window.close(); }
});

test("automatic removal shows progress and offers Repair only after failure", async () => {
  const space = { space: "team", desired: false, observed: "not-requested" };
  const options = { installed: true, account: { mode: "account", hostSupport: "supported", spaces: [
    { ...space, removal: { state: "running" } },
  ] } };
  const a = await app(options);
  const row = () => a.doc.querySelector('#review-spaces [data-space="team"]');
  try {
    assert.equal(row()?.querySelector('[role="status"]')?.textContent, "Removing this space…");
    assert.equal(row()?.querySelector("button"), null);
    options.account.spaces = [{ ...space, removal: { state: "failed" } }];
    await a.push();
    assert.deepEqual([...row()!.querySelectorAll("button")].map(button => button.textContent), ["Repair"]);
    assert.match(row()?.textContent ?? "", /Removing this space from this computer didn't finish\. Choose Repair to finish it\./);
    options.account.spaces = [];
    await a.push();
    assert.equal(row(), null);
    assert.equal(a.calls.some(call => call.op === "repair-apply" || call.op === "repair-plan"), false);
  } finally { a.dom.window.close(); }
});

test("a wanted space offers one scoped Repair for a blocked host or a refused local removal", async () => {
  for (const removed of [false, true]) {
    const account = { mode: "account", hostSupport: "supported", spaces: [
      { space: "team", desired: true, observed: removed ? "removed on this computer" : "not-requested", lastRefusal: "Manager is not answering" },
    ] };
    const a = await app({ installed: true, account, repairPlan: { digest: DIGEST, steps: [] } }, [
      { space: "team", state: "refused", hostingIntent: !removed, startupFailure: "manager-cleanup-repair-required" },
    ]);
    try {
      const row = a.doc.querySelector(`${removed ? "#review-spaces" : "#connected-spaces"} [data-space="team"]`);
      assert.ok(row);
      assert.match(row.textContent ?? "", removed ? /Removing this space from this computer didn't finish/ : /This space's agent host can't start until Repair removes an old registration\./);
      const buttons = row.querySelectorAll("button");
      assert.deepEqual([...buttons].map(button => button.textContent), removed ? ["Repair"] : ["Repair", "Remove"]);
      buttons[0]!.click(); await settle();
      assert.equal(a.calls.filter(call => call.op === "repair-plan").at(-1)?.space, "team");
    } finally { a.dom.window.close(); }
  }
});

test("a wanted space without hosting intent offers Remove before cleanup", async () => {
  const account = { mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: true, observed: "not-requested" },
  ] };
  const a = await app({ installed: true, account }, [
    { space: "team", state: "refused", hostingIntent: false, startupFailure: "manager-cleanup-repair-required" },
  ]);
  try {
    const row = a.doc.querySelector('#connected-spaces [data-space="team"]');
    assert.ok(row?.textContent?.includes("An old registration of this computer is still in this space. Remove the space from this computer to clear it."));
    assert.deepEqual([...row!.querySelectorAll("button")].map(button => button.textContent), ["Remove"]);
  } finally { a.dom.window.close(); }
});

test("the row can retry an unconfirmed machine registration close with the same plan", async () => {
  const step = { step: "service-registration", outcome: "fix", consent: "replace-service-registration", space: "team", found: "The registration was lost." };
  const sentence = "The space couldn't confirm the old registration is closed, so nothing changed.";
  const account = { mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "not-requested" }] };
  let applied = false;
  const a = await app({ installed: true, account, repairPlan: { digest: DIGEST, steps: [step] }, serviceControl: request => {
    if (request.op === "status") return { state: "ready", version: "test", account, serviceIdentityRepair: [{ space: "team", ...(applied ? { unconfirmed: true } : {}) }] };
    if (request.op === "repair-apply") { applied = true; return { repaired: false, steps: [{ ...step, failed: sentence }], remaining: [step] }; }
  } });
  try {
    const row = () => a.doc.querySelector('#connected-spaces [data-space="team"]');
    assert.match(row()?.textContent ?? "", /registration in this space was lost/);
    row()!.querySelector("button")!.click(); await settle();
    await a.click("repair-apply");
    await a.click("repair-apply");
    assert.ok(row()?.textContent?.includes(sentence));
    row()!.querySelector("button")!.click(); await settle();
    assert.equal(a.node("repair-apply").textContent, "Repair");
    await a.click("repair-apply");
    assert.equal(a.calls.filter(request => request.op === "repair-apply").length, 2);
  } finally { a.dom.window.close(); }
});

test("a launch-ready space row that asks for Repair is not drawn as connected", async () => {
  const account = { mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] };
  // The Manager answers and the row has no saved refusal, so the window marks the space launch-ready; the registration is lost.
  const status = { state: "ready", version: "test", account, serviceIdentityRepair: [{ space: "team" }],
    managers: [{ space: "team", state: "answering", instanceId: "instance", connectors: [{ state: "available" }] }] };
  const a = await app({ installed: true, account, serviceControl: request => request.op === "status" ? status : undefined });
  try {
    const row = a.doc.querySelector('#connected-spaces [data-space="team"]')!;
    assert.ok(row, "the launch-ready space is listed");
    assert.equal(row.querySelector("small")?.textContent, "This computer's registration in this space was lost. Repair registers it again.");
    assert.deepEqual([...row.querySelectorAll("button")].map(button => button.textContent), ["Repair", "Remove"]);
    const dot = row.querySelector(".dot")!;
    assert.equal(dot.classList.contains("connected"), false, "a row that asks for Repair is not drawn with the connected dot");
    assert.equal(dot.classList.contains("error"), true, "it uses the tone a row with a problem it can fix already has");
  } finally { a.dom.window.close(); }
});

for (const [count, description] of [[1, "One space below needs a repair."], [2, "2 spaces below need a repair."]] as const) {
  test(`the headline stays Working and the description points at the ${count === 1 ? "row" : "rows"} that ask for a registration repair`, async () => {
    const spaces = ["team", "research", "plain"].slice(0, count).map(space => ({ space, desired: true, observed: "connected" }));
    const account = { mode: "account", hostSupport: "supported", spaces: [...spaces, { space: "plain", desired: true, observed: "connected" }] };
    const status = { state: "ready", version: "test", account, serviceIdentityRepair: spaces.map(({ space }) => ({ space })),
      managers: account.spaces.map(({ space }) => ({ space, state: "answering", instanceId: `instance-${space}`, connectors: [{ state: "available" }] })) };
    const a = await app({ installed: true, account, serviceControl: request => request.op === "status" ? status : undefined });
    try {
      assert.equal(a.node("sidebar-status-word").textContent, "Working");
      assert.equal(a.node("connection-title").textContent, "This computer is connected");
      assert.equal(a.node("connection-description").textContent, description);
    } finally { a.dom.window.close(); }
  });
}

test("a space row with a saved refusal that asks for a registration repair keeps the existing headline", async () => {
  const account = { mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }, { space: "plain", desired: true, observed: "connected" },
    { space: "held", desired: true, observed: "connected", lastRefusal: "space connection refused; inspect daemon status" }] };
  const status = { state: "ready", version: "test", account, serviceIdentityRepair: [{ space: "team" }, { space: "held" }],
    managers: account.spaces.map(({ space }) => ({ space, state: "answering", instanceId: `instance-${space}`, connectors: [{ state: "available" }] })) };
  const a = await app({ installed: true, account, serviceControl: request => request.op === "status" ? status : undefined });
  try {
    assert.equal(a.node("connection-title").textContent, "Can't connect to one of your spaces");
    assert.equal(a.node("connection-description").textContent, "Each space below shows what happened.");
  } finally { a.dom.window.close(); }
});

const runningService = { availability: "running", version: "0.192.0", kind: "app", own: true, identityKnown: true, agents: [], lines: [] };
const reviewer = { id: "agent:team:reviewer-1", label: "reviewer in My team", kind: "agent" };

for (const [platform, location] of [
  ["darwin", "/Applications/Cotal.app/Contents/Resources/runtime/dist/cotal.js"],
  ["win32", "C:\\Program Files\\Cotal\\runtime\\dist\\cotal.js"],
  ["linux", "/usr/lib/cotal/runtime/dist/cotal.js"],
] as const) {
  test(`Settings shows the service location on ${platform}`, async () => {
    const a = await app({ installed: true, connected: true, platform, serviceControl: r => r.op === "service" ? { ...runningService, location, agents: [reviewer.label], lines: [reviewer] } : undefined });
    try {
      await a.click("view-settings");
      assert.match(a.node("service-portrait").textContent!, /Running.*version 0\.192\.0/);
      assert.equal(a.node("service-agent-names").textContent, reviewer.label);
      assert.ok(a.node("service-manage-row").textContent!.includes(location), "Settings shows the recorded runtime location");
    } finally { a.dom.window.close(); }
  });
}

for (const [op, panel] of [["stop", "service-confirmation"], ["restart", "service-manage-confirmation"]] as const) {
  test(`Settings still asks before ${op} when no agents are running`, async () => {
    const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? runningService : r.op === op ? r.confirm === true ? { state: op === "stop" ? "stopped" : "restarted" } : { state: "needs-confirm", agents: [], lines: [] } : undefined });
    try {
      await a.click("view-settings");
      assert.equal(a.node(`${op}-service`).hidden, false);
      await a.click(`${op}-service`);
      assert.equal(a.node(panel).hidden, false, `show an explicit ${op} confirmation even for an empty list`);
      assert.match(a.node(panel).textContent!, /No agents are running\./);
      assert.equal(a.calls.some(r => r.op === op && r.confirm === true), false);
    } finally { a.dom.window.close(); }
  });
}

// Restart and Stop name what can be lost while nothing yet reports that an agent's recovery is verified: any list with an
// agent warns that conversation history can be lost. The focused heading points at that warning.
const host = { id: "host:team", label: "My team's agent host", kind: "host" };
const HISTORY = {
  restart: {
    agent: "Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:",
    mixed: "Restarting can interrupt work in progress. Some agents may lose their conversation history. Agent hosts restart with the service. Affected agents and hosts:",
    host: "These agent hosts stop, and they start again with the background service:",
  },
  stop: {
    agent: "Stopping the background service can interrupt work in progress. Some agents may lose their conversation history. Affected agents:",
    mixed: "Stopping the background service can interrupt work in progress. Some agents may lose their conversation history. Affected agents and hosts:",
    host: "These agent hosts will stop:",
  },
} as const;
const PARTS = {
  restart: { open: "restart-service", panel: "service-manage-confirmation", title: "service-manage-title", copy: "service-manage-copy", list: "service-manage-agents", confirm: "service-manage-confirm", cancel: "service-manage-cancel" },
  stop: { open: "stop-service", panel: "service-confirmation", title: "service-confirm-title", copy: "service-confirm-copy", list: "service-confirm-agents", confirm: "service-confirm", cancel: "service-cancel" },
} as const;
for (const op of ["restart", "stop"] as const) {
  for (const [shape, lines] of [["agent", [reviewer]], ["mixed", [reviewer, host]], ["host", [host]]] as const) {
    const warns = shape !== "host";
    test(`${op} with ${shape === "agent" ? "an agent" : shape === "mixed" ? "an agent and an agent host" : "only an agent host"} ${warns ? "warns that conversation history can be lost" : "keeps the host wording, with no history warning"}`, async () => {
      const parts = PARTS[op];
      const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...runningService, agents: lines.map(line => line.label), lines } : r.op === op ? r.confirm === true ? { state: op === "stop" ? "stopped" : "restarted" } : { state: "needs-confirm", agents: lines.map(line => line.label), lines } : undefined });
      try {
        await a.click("view-settings");
        await a.click(parts.open);
        assert.equal(a.node(parts.panel).hidden, false);
        assert.equal(a.node(parts.copy).textContent, HISTORY[op][shape]);
        assert.equal(a.node(parts.list).textContent, lines.map(line => line.label).join(""));
        assert.equal(a.doc.activeElement, a.node(parts.title), "the heading has focus");
        const described = (a.node(parts.title).getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
        assert.equal(described.includes(parts.copy), warns, `the heading ${warns ? "points at" : "does not need"} its warning`);
        assert.equal(a.calls.some(r => r.op === op && r.confirm === true), false, "nothing runs before the confirmation");
        await a.click(parts.cancel);
        assert.equal(a.calls.some(r => r.op === op && r.confirm === true), false, "Cancel sends nothing");
      } finally { a.dom.window.close(); }
    });
  }
}

for (const op of ["restart", "stop"] as const) {
  test(`${op} asks again with the warning when the list changes between the question and the answer`, async () => {
    const parts = PARTS[op];
    let listed: readonly typeof host[] | readonly typeof reviewer[] = [host];
    const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...runningService, agents: listed.map(line => line.label), lines: listed } : r.op === op ? r.confirm === true && JSON.stringify(r.agents) === JSON.stringify(listed.map(line => line.id)) ? { state: op === "stop" ? "stopped" : "restarted" } : { state: "needs-confirm", agents: listed.map(line => line.label), lines: listed } : undefined });
    try {
      await a.click("view-settings");
      await a.click(parts.open);
      assert.equal(a.node(parts.copy).textContent, HISTORY[op].host);
      listed = [reviewer];
      await a.click(parts.confirm);
      assert.equal(a.node(parts.panel).hidden, false, "a changed list asks again");
      assert.equal(a.node(parts.copy).textContent, HISTORY[op].agent, "the fresh question carries the warning for the agent now listed");
      assert.equal(a.node(parts.list).textContent, reviewer.label);
      assert.equal(a.doc.activeElement, a.node(parts.title));
      assert.ok((a.node(parts.title).getAttribute("aria-describedby") ?? "").split(/\s+/).includes(parts.copy));
      assert.equal(a.calls.filter(r => r.op === op && r.confirm === true).length, 1, "only the first confirmation was sent");
    } finally { a.dom.window.close(); }
  });
}

for (const op of ["restart", "stop"] as const) {
  test(`${op} asks again with the warning when the same name now belongs to a different agent`, async () => {
    const parts = PARTS[op];
    const again = { ...reviewer, id: "agent:team:reviewer-2" };
    let listed: readonly typeof reviewer[] = [reviewer];
    const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...runningService, agents: listed.map(line => line.label), lines: listed } : r.op === op ? r.confirm === true && JSON.stringify(r.agents) === JSON.stringify(listed.map(line => line.id)) ? { state: op === "stop" ? "stopped" : "restarted" } : { state: "needs-confirm", agents: listed.map(line => line.label), lines: listed } : undefined });
    try {
      await a.click("view-settings");
      await a.click(parts.open);
      listed = [again];
      await a.click(parts.confirm);
      assert.equal(a.node(parts.panel).hidden, false, "a different agent under the same name is asked about again");
      assert.equal(a.node(parts.list).textContent, reviewer.label);
      // The requests come from the window's realm; read them as plain values, as this file does elsewhere.
      assert.deepEqual(JSON.parse(JSON.stringify(a.calls.filter(r => r.op === op && r.confirm === true).map(r => r.agents))), [[reviewer.id]], "only the first agent was confirmed");
      assert.equal(a.node(parts.copy).textContent, HISTORY[op].agent);
      assert.equal(a.doc.activeElement, a.node(parts.title));
    } finally { a.dom.window.close(); }
  });
}

test("Remove after a Restart warning keeps its own words and no history warning", async () => {
  const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...runningService, agents: [reviewer.label], lines: [reviewer] } : undefined });
  try {
    await a.click("view-settings");
    await a.click("restart-service");
    assert.equal(a.node("service-manage-copy").textContent, HISTORY.restart.agent);
    await a.click("service-manage-cancel");
    await a.click("remove-service");
    assert.match(a.node("service-manage-copy").textContent!, /agents on other computers.*keep running/i);
    assert.doesNotMatch(a.node("service-manage-copy").textContent!, /conversation history/);
    assert.equal((a.node("service-manage-title").getAttribute("aria-describedby") ?? "").split(/\s+/).includes("service-manage-copy"), false, "Remove's heading carries no history warning");
  } finally { a.dom.window.close(); }
});

test("Settings re-prompts when the Remove agent list becomes empty", async () => {
  const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...runningService, agents: [reviewer.label], lines: [reviewer] } : r.op === "remove-service" ? { state: "needs-confirm", agents: [], lines: [] } : undefined });
  try {
    await a.click("view-settings");
    await a.click("remove-service");
    assert.equal(a.node("service-manage-agents").textContent, reviewer.label);
    await a.click("service-manage-confirm");
    assert.deepEqual(JSON.parse(JSON.stringify(a.calls.filter(r => r.op === "remove-service"))), [{ op: "remove-service", confirm: true, agents: [reviewer.id] }]);
    assert.equal(a.node("service-manage-confirmation").hidden, false, "keep confirmation open for the new empty list");
    assert.equal(a.node("service-manage-agents").textContent, "");
  } finally { a.dom.window.close(); }
});

test("Settings Remove warning names what keeps running", async () => {
  const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...runningService, agents: [reviewer.label], lines: [reviewer] } : undefined });
  try {
    await a.click("view-settings");
    await a.click("remove-service");
    assert.equal(a.node("service-manage-agents").textContent, reviewer.label);
    assert.match(a.node("service-manage-copy").textContent!, /agents on other computers.*keep running/i);
  } finally { a.dom.window.close(); }
});

// After Remove, the outcome says only what happened. Removal stops the Manager units it finds and does not end an agent held outside
// the service, so the outcome makes no claim about agents, whether a held agent was read, read as none, or could not be read. The
// service reply's display-only `heldAgents` member carries that held state; Set up again stays, and the approval ids are unchanged.
for (const [held, heldAgents] of [
  ["one held agent", { state: "read", agents: [{ id: "held:team:uid0", label: "builder in My team" }] }],
  ["no held agent", { state: "read", agents: [] }],
  ["the held state unknown", { state: "unknown" }],
] as const) {
  test(`Remove with ${held}: the outcome says the service is removed and nothing about agents, with Set up again`, async () => {
    let removed = false;
    const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service"
      ? (removed ? { availability: "absent", version: null, kind: null, own: false, identityKnown: true, agents: [], lines: [], heldAgents } : { ...runningService, availability: "stopped", agents: [reviewer.label], lines: [reviewer], heldAgents })
      : r.op === "remove-service" ? (r.confirm === true ? (removed = true, { state: "removed", unit: "test-service" }) : { state: "needs-confirm", agents: [reviewer.label], lines: [reviewer] }) : undefined });
    try {
      await a.click("view-settings");
      await a.click("remove-service");
      await a.click("service-manage-confirm");
      assert.deepEqual(JSON.parse(JSON.stringify(a.calls.filter(r => r.op === "remove-service"))), [{ op: "remove-service", confirm: true, agents: [reviewer.id] }], "one confirmed Remove with the reviewed id");
      assert.equal(a.node("service-portrait").textContent, "The background service is removed.", "the outcome makes no claim about agents");
      assert.equal(a.node("service-manage-action").textContent, "Set up again");
      assert.equal(a.node("service-manage-action").hidden, false);
    } finally { a.dom.window.close(); }
  });
}

test("Settings keeps the service state, version and agent list visible after Restart", async () => {
  const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...runningService, agents: [reviewer.label], lines: [reviewer] } : r.op === "restart" ? { state: "restarted" } : undefined });
  try {
    await a.click("view-settings");
    await a.click("restart-service");
    await a.click("service-manage-confirm");
    assert.equal(a.calls.filter(r => r.op === "service").length, 2, "the service was re-read after Restart");
    assert.match(a.node("service-portrait").textContent!, /Running.*version 0\.192\.0/);
    assert.equal(a.node("service-agent-names").textContent, reviewer.label);
  } finally { a.dom.window.close(); }
});

// What the stopped service says about a seat a custodian holds. The service reply carries it as the display-only member `heldAgents`, a closed union that holds
// a count and nothing else: absent (an older daemon), { state: "known", count } with a whole count from 0 to the bound, or { state: "unknown" } with no other key.
// Anything else that is present reads as unknown, never as absent and never as zero, and shows no value. Unknown is possibly held: a review asks before it confirms.
// The bound is the daemon's MAX_HELD_AGENTS, which is MAX_MANAGER_MAX_AGENTS, imported from the same file the app takes it from.
// The assertions read visible text only.
const stoppedPortraitReply = { availability: "stopped", version: "0.192.0", kind: "app", own: true, identityKnown: true, agents: [], lines: [] };
const known = (count: number) => ({ state: "known", count });
const STOPPED_SENTENCE = "The background service is stopped.";
const heldSentence = (count: number) => `${count} agent${count === 1 ? " is" : "s are"} still running while the service is stopped.`;
const UNCHECKED = "Cotal couldn’t check whether any agents are running.";
const UNCHECKED_OTHER = "Cotal couldn’t check whether any other agents are running.";
const NONE = "No agents are running.";
const UNREADABLE = "The agents could not be read.";
const unmanaged = [
  [known(0), NONE],
  [known(1), "1 agent is running, but Cotal isn’t managing it right now."],
  [known(2), "2 agents are running, but Cotal isn’t managing them right now."],
  [{ state: "unknown" }, "No agents are listed."],
] as const;

for (const [heldAgents, expected] of unmanaged) test(`running service: ${expected}`, async () => {
  const a = await app({ installed: true, connected: true,
    serviceControl: r => r.op === "service" ? { ...runningService, heldAgents } : undefined });
  try {
    await a.click("view-settings");
    const row = visibleText(a.node("service-manage-row"));
    assert.equal(occurrences(row, expected), 1);
    assert.equal(row.includes(NONE), expected === NONE);
    assert.ok(!row.includes("couldn’t check"));
  } finally { a.dom.window.close(); }
});

for (const [op, control] of [["restart", "restart-service"], ["stop", "stop-service"], ["remove-service", "remove-service"]] as const) {
  test(`running ${op} asks with a fresh unmanaged count and Cancel sends nothing`, async () => {
    let heldAgents = known(0);
    const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...runningService, heldAgents }
      : r.op === "stop" ? { state: "needs-confirm", lines: [], heldAgents } : undefined });
    try {
      await a.click("view-settings");
      assert.match(visibleText(a.node("service-manage-row")), /No agents are running\./);
      heldAgents = known(2);
      await a.click(control);
      const panel = op === "stop" ? "service-confirmation" : "service-manage-confirmation";
      const cancel = op === "stop" ? "service-cancel" : "service-manage-cancel";
      const copy = visibleText(a.node(panel));
      assert.equal(occurrences(copy, unmanaged[2][1]), 1);
      assert.ok(!copy.includes(NONE));
      await a.click(cancel);
      assert.deepEqual(sent(a, op), []);
    } finally { a.dom.window.close(); }
  });
}

test("the unmanaged note disappears after a Manager reports the adopted agent", async () => {
  let adopted = false;
  const before = { state: "ready", version: "test", managers: [], agents: [{ space: "team", state: "read", agents: [] }] };
  const a = await app({ installed: true, connected: true, homeStatus: before,
    serviceControl: r => r.op === "service" ? adopted ? { ...runningService, heldAgents: known(0), agents: [reviewer.label], lines: [reviewer] }
      : { ...runningService, heldAgents: known(1) } : undefined });
  try {
    await a.click("view-settings");
    assert.equal(a.node("service-held-note").textContent, unmanaged[1][1]);
    adopted = true;
    a.options.homeStatus = { ...before, agents: [{ space: "team", state: "read", agents: [{ name: reviewer.label, lifecycleUid: reviewer.id, state: "running", startedAt: "2026-12-23T00:00:00Z", cwd: "/fixture", application: "codex" }] }] };
    await a.push();
    assert.equal(a.node("service-held-note").hidden, true);
    assert.equal(a.node("service-agent-names").textContent, reviewer.label);
    assert.equal(a.calls.filter(r => r.op === "service").length, 2);
  } finally { a.dom.window.close(); }
});

const withOps = (service: Record<string, unknown>) => (r: Request): Record<string, unknown> | undefined => r.op === "service" ? service
  : r.op === "restart" ? (r.confirm === true ? { state: "restarted" } : { state: "needs-confirm", agents: [], lines: [] })
  : r.op === "remove-service" ? (r.confirm === true ? { state: "kept" } : { state: "needs-confirm", agents: [], lines: [] }) : undefined;
const sent = (a: { calls: Request[] }, op: string): unknown => JSON.parse(JSON.stringify(a.calls.filter(r => r.op === op && r.confirm === true).map(r => r.agents)));
const occurrences = (text: string, part: string): number => text.split(part).length - 1;
/** The text a person can read: every hidden element, and what it holds, is left out. */
const visibleText = (root: Element): string => {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) parts.push(node.textContent ?? "");
    else if (node.nodeType === 1 && !(node as HTMLElement).hidden) node.childNodes.forEach(walk);
  };
  walk(root);
  return parts.join(" ").replace(/\s+/g, " ").trim();
};
const stoppedSettings = async (reply: Record<string, unknown>) => {
  const a = await app({ installed: true, connected: true, serviceControl: withOps({ ...stoppedPortraitReply, ...reply }) });
  await a.click("view-settings");
  return a;
};
const connectedAccount = { hostSupport: "supported", spaces: [{ space: "s", desired: true, observed: "connected" }] } as const;

test("Settings says the service is stopped in one sentence for a stop the person made, with the Start button", async () => {
  const a = await app({ installed: true, connected: true, account: connectedAccount, serviceControl: withOps(stoppedPortraitReply) });
  try {
    await a.click("login"); await a.login();
    await a.stopByYou(); await a.tick();
    await a.click("view-settings");
    assert.equal(a.node("settings-service-row").hidden, false);
    assert.equal(a.node("settings-service-copy").textContent, STOPPED_SENTENCE);
    assert.equal(a.node("settings-service-fix").textContent, "Start service");
  } finally { a.dom.window.close(); }
});

test("Settings with a stop the person made and held agents says each sentence once, and says nothing that contradicts it", async () => {
  const a = await app({ installed: true, connected: true, account: connectedAccount, serviceControl: withOps({ ...stoppedPortraitReply, heldAgents: known(2) }) });
  try {
    await a.click("login"); await a.login();
    await a.stopByYou(); await a.tick();
    await a.click("view-settings");
    const shown = visibleText(a.node("settings-panel"));
    assert.equal(occurrences(shown, STOPPED_SENTENCE), 1, "the stopped sentence is said once");
    assert.equal(occurrences(shown, heldSentence(2)), 1, "the count sentence is said once");
    assert.ok(!shown.includes("can't run"), "a stopped service with held agents does not say agents can't run");
    assert.ok(!shown.includes(NONE), "and does not say none are running");
  } finally { a.dom.window.close(); }
});

for (const count of [1, 2, MAX_HELD_AGENTS]) {
  test(`Settings shows ${count} known held agent${count === 1 ? "" : "s"} as a count once, apart from the managed list, and never says none`, async () => {
    const a = await stoppedSettings({ heldAgents: known(count) });
    try {
      const row = visibleText(a.node("service-manage-row"));
      assert.equal(occurrences(row, heldSentence(count)), 1);
      assert.ok(!row.includes(NONE) && !row.includes("can't run") && !row.includes(STOPPED_SENTENCE), "no none, no can't run and no second stopped prefix on the held note");
      assert.equal(a.node("service-agent-names").textContent, "", "the managed list holds nothing of the held count");
    } finally { a.dom.window.close(); }
  });
}

test("Settings with a managed agent and known held agents lists the managed agent alone in the managed list", async () => {
  const a = await stoppedSettings({ agents: [reviewer.label], lines: [reviewer], heldAgents: known(1) });
  try {
    const row = visibleText(a.node("service-manage-row"));
    assert.equal(a.node("service-agent-names").textContent, reviewer.label);
    assert.equal(occurrences(row, heldSentence(1)), 1);
    assert.ok(!row.includes(NONE));
  } finally { a.dom.window.close(); }
});

test("an agent host is not counted among the held agents", async () => {
  const a = await stoppedSettings({ agents: [host.label], lines: [host], heldAgents: known(1) });
  try {
    const row = visibleText(a.node("service-manage-row"));
    assert.equal(occurrences(row, heldSentence(1)), 1, "the count is the daemon's, and a host adds nothing to it");
    assert.ok(!row.includes(heldSentence(2)));
  } finally { a.dom.window.close(); }
});

test("a known count of zero is a known empty: Settings says none are running and nothing about a check", async () => {
  const a = await stoppedSettings({ heldAgents: known(0) });
  try {
    const row = visibleText(a.node("service-manage-row"));
    assert.equal(occurrences(row, NONE), 1);
    assert.ok(!row.includes("still running while the service is stopped") && !row.includes("couldn’t check"));
  } finally { a.dom.window.close(); }
});

for (const [name, reply, sentence] of [
  ["alone", {}, UNCHECKED],
  ["beside a proven managed agent", { agents: [reviewer.label], lines: [reviewer] }, UNCHECKED_OTHER],
  ["beside an agent host only", { agents: [host.label], lines: [host] }, UNCHECKED],
] as [string, Record<string, unknown>, string][]) {
  test(`an unchecked held state ${name} says it could not check, says other only for a proven agent, and never says none`, async () => {
    const a = await stoppedSettings({ ...reply, heldAgents: { state: "unknown" } });
    try {
      const row = visibleText(a.node("service-manage-row"));
      assert.equal(occurrences(row, sentence), 1);
      if (sentence === UNCHECKED) assert.ok(!row.includes("any other agents"), "a host is not a running agent, so the sentence does not say other");
      assert.ok(!row.includes(NONE) && !row.includes("can't run"));
      assert.equal(a.node("service-agent-names").textContent, "agents" in reply ? (reply.agents as string[])[0] : "");
    } finally { a.dom.window.close(); }
  });
}

for (const [name, held] of [["known held agents", known(1)], ["an unchecked held state", { state: "unknown" }], ["no held member", undefined]] as [string, unknown][]) {
  test(`unreadable agents with ${name} say so once and offer Check again, then Repair`, async () => {
    const a = await stoppedSettings({ agents: null, lines: null, ...(held === undefined ? {} : { heldAgents: held }) });
    try {
      const counted = name === "known held agents";
      const check = (): void => {
        const row = visibleText(a.node("service-manage-row"));
        assert.equal(occurrences(row, UNREADABLE), 1, "the unreadable sentence is said once");
        assert.ok(!row.includes(NONE));
        assert.equal(occurrences(row, heldSentence(1)), counted ? 1 : 0, "a known count is shown apart; no other case adds a held sentence");
        assert.ok(!row.includes("couldn’t check"), "an unchecked held state adds nothing beside the unreadable sentence");
      };
      check();
      assert.equal(a.node("service-manage-action").textContent, "Check again");
      await a.click("service-manage-action");
      check();
      assert.equal(a.node("service-manage-action").textContent, "Repair", "the second unreadable result offers Repair");
    } finally { a.dom.window.close(); }
  });
}

/** Every present value the closed union does not allow. Each reads as unknown as a whole, shows no value, and is asked about before anything is confirmed. */
const malformedHeld: [string, unknown][] = [
  ["null", null], ["a bare number", 3], ["a text", "known"], ["a list", []], ["an old list shape", { state: "read", agents: [{ id: "held:team:x", label: "builder in My team" }] }],
  ["an object with no state", { count: 1 }], ["an object with a state word it does not know", { state: "maybe" }], ["an empty object", {}],
  ["known with no count", { state: "known" }], ["known with a count that is not a number", { state: "known", count: "1" }], ["known with a fractional count", { state: "known", count: 1.5 }],
  ["known with a negative count", { state: "known", count: -1 }], ["known with an infinite count", { state: "known", count: Infinity }],
  [`known with a count over the bound`, { state: "known", count: MAX_HELD_AGENTS + 1 }],
  ["known with a key it should not carry", { state: "known", count: 1, agents: [] }], ["unknown with a count", { state: "unknown", count: 1 }],
  ["unknown with a key it should not carry", { state: "unknown", note: "x" }],
];
for (const [shape, member] of malformedHeld) {
  test(`a held member that is ${shape} is read as unchecked as a whole: no value, never none, and a review asks first and approves nothing`, async () => {
    const a = await stoppedSettings({ heldAgents: member });
    try {
      const row = visibleText(a.node("service-manage-row"));
      assert.equal(occurrences(row, UNCHECKED), 1);
      assert.ok(!row.includes(NONE) && !/\d+ agents? (is|are) still running/.test(row), "no count of a bad member is shown");
      await a.click("restart-service");
      assert.equal(a.node("service-manage-confirmation").hidden, false, "a malformed member is asked about, never taken as no held agents");
      assert.equal(a.calls.some(r => r.op === "restart" && r.confirm === true), false, "nothing is confirmed before the person confirms");
      assert.equal(occurrences(visibleText(a.node("service-manage-confirmation")), UNCHECKED), 1);
      assert.equal(a.node("service-manage-agents").textContent, "");
      await a.click("service-manage-confirm");
      assert.deepEqual(sent(a, "restart"), [[]], "one confirmation, with no agent id");
    } finally { a.dom.window.close(); }
  });
}

test("a reply with no held member is an older daemon: Settings and Restart read as before, with no check sentence", async () => {
  const a = await stoppedSettings({});
  try {
    const row = visibleText(a.node("service-manage-row"));
    assert.equal(occurrences(row, NONE), 1);
    assert.ok(!row.includes("couldn’t check") && !row.includes("still running while the service is stopped"));
    await a.click("restart-service");
    const panel = visibleText(a.node("service-manage-confirmation"));
    assert.equal(occurrences(panel, NONE), 1);
    assert.ok(!panel.includes("couldn’t check"));
    await a.click("service-manage-confirm");
    assert.deepEqual(sent(a, "restart"), [[]]);
  } finally { a.dom.window.close(); }
});

for (const [op, open] of [["restart", "restart-service"], ["remove-service", "remove-service"]] as const) {
  const panelOf = (a: { node: (id: string) => HTMLElement }): string => visibleText(a.node("service-manage-confirmation"));
  test(`${op} with known held agents and no managed agent asks with an empty list, says the count once, and sends no held id`, async () => {
    const a = await stoppedSettings({ heldAgents: known(2) });
    try {
      await a.click(open);
      assert.equal(a.node("service-manage-agents").textContent, "", "no held agent is in the list a person approves");
      assert.equal(occurrences(panelOf(a), heldSentence(2)), 1);
      assert.ok(!panelOf(a).includes(NONE) && !panelOf(a).includes(STOPPED_SENTENCE));
      await a.click("service-manage-confirm");
      assert.deepEqual(sent(a, op), [[]]);
    } finally { a.dom.window.close(); }
  });

  test(`${op} with one managed agent and known held agents lists and confirms the managed id only`, async () => {
    const a = await stoppedSettings({ agents: [reviewer.label], lines: [reviewer], heldAgents: known(1) });
    try {
      await a.click(open);
      assert.equal(a.node("service-manage-agents").textContent, reviewer.label);
      assert.equal(occurrences(panelOf(a), heldSentence(1)), 1);
      await a.click("service-manage-confirm");
      assert.deepEqual(sent(a, op), [[reviewer.id]]);
    } finally { a.dom.window.close(); }
  });

  for (const [name, reply, sentence, ids] of [
    ["alone", {}, UNCHECKED, []],
    ["beside a proven managed agent", { agents: [reviewer.label], lines: [reviewer] }, UNCHECKED_OTHER, [reviewer.id]],
    ["beside an agent host only", { agents: [host.label], lines: [host] }, UNCHECKED, [host.id]],
  ] as [string, Record<string, unknown>, string, string[]][]) {
    test(`${op} with an unchecked held state ${name} asks first, says it could not check, never says none, and approves only the managed ids`, async () => {
      const a = await stoppedSettings({ ...reply, heldAgents: { state: "unknown" } });
      try {
        await a.click(open);
        assert.equal(a.node("service-manage-confirmation").hidden, false, "an unchecked held state is asked about, never taken as no held agents");
        assert.equal(a.calls.some(r => r.op === op && r.confirm === true), false, "nothing is confirmed before the person confirms");
        assert.equal(occurrences(panelOf(a), sentence), 1);
        if (sentence === UNCHECKED) assert.ok(!panelOf(a).includes("any other agents"));
        assert.ok(!panelOf(a).includes(NONE));
        await a.click("service-manage-confirm");
        assert.deepEqual(sent(a, op), [ids]);
      } finally { a.dom.window.close(); }
    });
  }
}

test("Restart with a known count of zero keeps its none-are-running sentence", async () => {
  const a = await stoppedSettings({ heldAgents: known(0) });
  try {
    await a.click("restart-service");
    assert.equal(occurrences(visibleText(a.node("service-manage-confirmation")), NONE), 1);
    await a.click("service-manage-confirm");
    assert.deepEqual(sent(a, "restart"), [[]]);
  } finally { a.dom.window.close(); }
});

test("Restart asked again after a changed list keeps the held count once and still lists managed agents only", async () => {
  let listed: readonly typeof reviewer[] = [];
  const control = (r: Request): Record<string, unknown> | undefined => r.op === "service" ? { ...stoppedPortraitReply, heldAgents: known(1) }
    : r.op === "restart" ? (r.confirm === true ? { state: "needs-confirm", agents: listed.map(line => line.label), lines: listed } : undefined) : undefined;
  const a = await app({ installed: true, connected: true, serviceControl: control });
  try {
    await a.click("view-settings");
    await a.click("restart-service");
    listed = [reviewer];
    await a.click("service-manage-confirm");
    assert.equal(a.node("service-manage-confirmation").hidden, false, "a changed list asks again");
    assert.equal(a.node("service-manage-agents").textContent, reviewer.label, "the fresh list is the managed agent");
    assert.equal(occurrences(visibleText(a.node("service-manage-confirmation")), heldSentence(1)), 1);
  } finally { a.dom.window.close(); }
});

// A malformed or unchecked member leaves the approval set where it was: the confirmation names the managed ids the service listed, and nothing else.
for (const [op, open] of [["restart", "restart-service"], ["remove-service", "remove-service"]] as const) {
  test(`${op}: the approval set is the managed ids whatever the held member says`, async () => {
    for (const member of [known(3), { state: "unknown" }, { state: "read", agents: [{ id: "held:team:x", label: "builder in My team" }] }, undefined]) {
      const a = await stoppedSettings({ agents: [reviewer.label], lines: [reviewer], ...(member === undefined ? {} : { heldAgents: member }) });
      try {
        await a.click(open);
        await a.click("service-manage-confirm");
        assert.deepEqual(sent(a, op), [[reviewer.id]]);
      } finally { a.dom.window.close(); }
    }
  });
}

const REMOVE_EXPLANATION = "The background service and the agents it runs on this computer stop. The app and Cotal in the terminal stay available. Agents on other computers keep running. Your sign-in and spaces stay in Cotal. After Set up again, you can reconnect this computer to your spaces.";

test("Settings keeps the version and setup line in the portrait beside the stopped sentence", async () => {
  const a = await stoppedSettings({ heldAgents: known(1) });
  try {
    assert.match(a.node("service-portrait").textContent!, /version 0\.192\.0/);
    assert.match(a.node("service-portrait").textContent!, /set up by this app/);
  } finally { a.dom.window.close(); }
});

test("unreadable agents and an unreadable held state show the version line then the unreadable sentence, with no second unknown sentence", async () => {
  const a = await stoppedSettings({ agents: null, lines: null, heldAgents: { state: "unknown" } });
  try {
    const row = visibleText(a.node("service-manage-row"));
    assert.equal(occurrences(row, UNREADABLE), 1);
    assert.equal(occurrences(row, UNCHECKED) + occurrences(row, UNCHECKED_OTHER), 0);
    assert.ok(row.indexOf("version 0.192.0") < row.indexOf(UNREADABLE), "the version line sits before the unreadable sentence");
    assert.equal(a.node("service-manage-action").textContent, "Check again");
  } finally { a.dom.window.close(); }
});

test("Remove with no managed agent keeps its full explanation and shows the held note once, after the explanation", async () => {
  const a = await stoppedSettings({ heldAgents: known(2) });
  try {
    await a.click("remove-service");
    const panel = visibleText(a.node("service-manage-confirmation"));
    assert.equal(a.node("service-manage-copy").textContent, REMOVE_EXPLANATION);
    assert.equal(occurrences(panel, heldSentence(2)), 1);
    assert.ok(panel.indexOf(REMOVE_EXPLANATION) < panel.indexOf(heldSentence(2)));
    assert.ok(!panel.includes(NONE));
  } finally { a.dom.window.close(); }
});

test("Remove with a known count of zero shows no held note and never a none-running line", async () => {
  const a = await stoppedSettings({ heldAgents: known(0) });
  try {
    await a.click("remove-service");
    const panel = visibleText(a.node("service-manage-confirmation"));
    assert.equal(a.node("service-manage-copy").textContent, REMOVE_EXPLANATION);
    assert.ok(!panel.includes(NONE) && !panel.includes("still running while the service is stopped") && !panel.includes("couldn’t check"));
  } finally { a.dom.window.close(); }
});

test("Restart with managed agents keeps the history warning and its accessible description and shows the held note once", async () => {
  const a = await stoppedSettings({ agents: [reviewer.label], lines: [reviewer], heldAgents: known(2) });
  try {
    await a.click("restart-service");
    assert.equal(a.node("service-manage-copy").textContent, "Restarting can interrupt work in progress. Some agents may lose their conversation history. Affected agents:");
    assert.ok((a.node("service-manage-title").getAttribute("aria-describedby") ?? "").split(/\s+/).includes("service-manage-copy"));
    assert.equal(occurrences(visibleText(a.node("service-manage-confirmation")), heldSentence(2)), 1);
  } finally { a.dom.window.close(); }
});

test("the held note is said once across the summary and an open review", async () => {
  const a = await stoppedSettings({ heldAgents: known(2) });
  try {
    assert.equal(occurrences(visibleText(a.node("service-manage-row")), heldSentence(2)), 1);
    await a.click("restart-service");
    assert.equal(occurrences(visibleText(a.node("service-manage-row")), heldSentence(2)), 1, "the note is said once across the summary and the review");
    await a.click("service-manage-cancel");
    assert.equal(occurrences(visibleText(a.node("service-manage-row")), heldSentence(2)), 1, "and returns once when the review closes");
  } finally { a.dom.window.close(); }
});

test("no held note stays on an outcome", async () => {
  const a = await app({ installed: true, connected: true, serviceControl: r => r.op === "service" ? { ...stoppedPortraitReply, heldAgents: known(2) }
    : r.op === "remove-service" ? (r.confirm === true ? { state: "removed", unit: "test-service" } : { state: "needs-confirm", agents: [], lines: [] }) : undefined });
  try {
    await a.click("view-settings");
    await a.click("remove-service");
    await a.click("service-manage-confirm");
    const row = visibleText(a.node("service-manage-row"));
    assert.ok(!row.includes("still running while the service is stopped") && !row.includes("couldn’t check") && !row.includes(NONE));
  } finally { a.dom.window.close(); }
});

test("connected and pending spaces retain the connected view and waiting row", async () => {
  const a = await app({ installed: true, connected: true, count: 2, serviceState: "approval-pending" });
  try {
    assert.equal(a.node("connection-title").textContent, "This computer is connected");
    assert.equal(a.node("sidebar-status-dot").dataset.tone, "ok");
    assert.equal(a.node("dashboard").hidden, false);
    assert.equal(a.doc.querySelectorAll('[data-testid="connected-space-row"]').length, 2);
    assert.match(a.node("connected-spaces").textContent!, /Other team.*Waiting for (?:the space )?owner (?:to approve|approval)/);
  } finally { a.dom.window.close(); }
});

test("loading stays neutral until the native service answers", async () => {
  const a = await app({ loading: true });
  try {
    assert.ok(a.doc.querySelector(".app.loading"));
    assert.equal(a.node("sidebar-status-word").textContent, "Reconnecting");
    assert.equal(a.node("sidebar-status-dot").dataset.tone, "waiting");
    assert.equal(a.calls.length, 1);
  }
  finally { a.dom.window.close(); }
});

for (const [id, sentence] of [["copy-code", "Approval code copied."], ["blocked", "This action is unavailable right now."]] as const) {
  test(`a second press of ${id} is announced again, although its sentence is the same`, async () => {
    const a = await app({ loginReason: "expired" });
    try {
      await a.click("login");
      const blocked = a.dom.window.document.createElement("button");
      blocked.id = "blocked"; blocked.setAttribute("aria-disabled", "true");
      a.node("copy-code").after(blocked);
      const said: string[] = [];
      new a.dom.window.MutationObserver(() => said.push(a.node("announcer").textContent ?? ""))
        .observe(a.node("announcer"), { childList: true, characterData: true, subtree: true });
      const press = async () => {
        await a.click(id);
        await new Promise<void>(resolve => a.dom.window.requestAnimationFrame(() => resolve()));
        await settle();
      };
      await press();
      assert.deepEqual(said, [sentence], "the first press is announced once");
      if (id === "copy-code") {
        assert.equal(a.node(id).textContent, "Copied");
        await a.quietTick();
        assert.notEqual(a.node(id).textContent, "Copied", "the button takes a press again, which it ignores while it says Copied");
      }
      await press();
      assert.deepEqual(said, [sentence, "", sentence], "the second press is announced again");
    } finally { a.dom.window.close(); }
  });
}

test("the Copy button has its icon again after it said Copied", async () => {
  const a = await app({ loginReason: "expired" });
  try {
    await a.click("login");
    const button = a.node("copy-code");
    assert.equal(button.querySelectorAll("svg.icon-copy").length, 1, "the button starts with its icon");
    const before = button.innerHTML;
    await a.click("copy-code");
    assert.equal(button.textContent, "Copied");
    await a.quietTick();
    assert.equal(button.innerHTML, before, "the icon is back with the word");
  } finally { a.dom.window.close(); }
});

test("approval code counts down, copies, expires and serializes a requested replacement", async () => {
  const a = await app({ loginReason: "expired" });
  try {
    await a.click("login"); await a.click("login");
    assert.equal(a.calls.filter(r => r.op === "login").length, 1);
    assert.equal(a.node("approval-expiry").textContent, "Expires in 9:41");
    await a.click("copy-code"); assert.equal(a.copied(), "ABCD"); assert.equal(a.node("copy-code").textContent, "Copied");
    a.advance(1000); assert.equal(a.node("approval-expiry").textContent, "Expires in 9:40");
    a.advance(580000); assert.equal(a.node("connection-title").textContent, "Your code has expired");
    assert.equal(a.node("recover").textContent, "Get a new code");
    await a.click("recover"); await a.click("recover");
    assert.equal(a.calls.filter(r => r.op === "login").length, 1, "no second request while native attempt is settling");
    await a.login(); assert.equal(a.calls.filter(r => r.op === "login").length, 2);
  } finally { a.dom.window.close(); }
});

test("polling preserves each step, entered host, focus and progress node identity", async () => {
  const a = await app({ count: 2 });
  const unchanged = async () => {
    const before = a.node("connection-title").textContent, active = a.doc.activeElement;
    const marker = a.node("setup-progress").firstElementChild;
    await a.tick(); assert.equal(a.node("connection-title").textContent, before); assert.equal(a.doc.activeElement, active);
    assert.equal(a.node("setup-progress").firstElementChild, marker);
  };
  try {
    await a.click("other-host"); a.node<HTMLInputElement>("provider").value = "https://example.com/auth"; a.node("provider").focus();
    await unchanged(); assert.equal(a.node<HTMLInputElement>("provider").value, "https://example.com/auth");
    await a.click("login"); a.node("copy-code").focus(); await unchanged();
    await a.login(); a.node("space").focus(); await unchanged();
    a.node<HTMLSelectElement>("space").value = "team";
    a.node("space").dispatchEvent(new a.dom.window.Event("change")); await settle();
    assert.equal(a.node("retry-login").closest("[hidden]"), null);
    a.node("retry-login").focus(); await unchanged();
    await a.click("connect"); await a.click("connect"); await unchanged();
    assert.equal(a.calls.filter(r => r.op === "setup").length, 1);
    await a.setup(); a.node("dashboard").focus(); await unchanged();
  } finally { a.dom.window.close(); }
});

test("Enter invokes the visible primary and Escape closes Details", async () => {
  const a = await app();
  try {
    a.node("connection-title").focus();
    a.node("connection-title").dispatchEvent(new a.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle(); assert.equal(a.calls.filter(r => r.op === "login").length, 1);
    const opened = a.urls.length;
    a.node("connection-title").dispatchEvent(new a.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await settle();
    assert.equal(a.urls.length, opened + 1, "Enter reopens approval, not the hidden login button");
    await a.login(); await a.click("connect");
    a.node<HTMLDetailsElement>("details").open = true;
    a.doc.dispatchEvent(new a.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(a.node<HTMLDetailsElement>("details").open, false);
    assert.equal(a.doc.activeElement, a.node("details").querySelector("summary"));
    assert.equal(a.doc.querySelectorAll('[aria-live="polite"]').length, 1);
  } finally { a.dom.window.close(); }
});

for (const [status, reason, message, title] of [
  [400, "authorization-refused", "the provider refused device authorization; check --idp uses the auth base URL and --client-id is accepted by the provider", "The sign-in service refused the request."],
  [503, "unreachable", "the provider could not be reached", "The sign-in service isn't answering."],
] as const) test(`device-code HTTP ${status} gives plain sign-in copy and Details`, async () => {
  const a = await app({ installed: true, serviceControl: request => request.op === "login" ? { outcome: "failed", reason, message } : undefined });
  try {
    await a.click("login");
    assert.doesNotMatch(a.node("refusal-detail").textContent ?? "", /--idp|--client-id/);
    assert.equal(a.node("connection-title").textContent, title);
    assert.equal(a.calls.filter(request => request.op === "login").length, 1);
  } finally { a.dom.window.close(); }
});
for (const reason of ["denied", "expired", "unreachable"]) test(`sign-in ${reason} has a designed recovery`, async () => {
  const a = await app({ loginReason: reason });
  try {
    await a.click("login"); await a.login();
    assert.equal(a.node("recovery-panel").hidden, false);
    assert.match(a.node("refusal-detail").textContent!, new RegExp(reason));
    a.options.loginReason = undefined;
    await a.click("recover");
    if (reason !== "unreachable") assert.equal(a.calls.filter(r => r.op === "login").length, 2);
    else assert.ok(a.calls.filter(r => r.op === "status").length > 1);
  } finally { a.dom.window.close(); }
});

test("a temporary location offers Move to Applications and does not install", async () => {
  const a = await app({ installed: true, setupCode: "TRANSIENT_LOCATION" });
  try {
    await a.click("connect");
    await a.setup();
    assert.equal(a.node("recovery-panel").hidden, false);
    assert.equal(a.node("recover").textContent, "Move to Applications");
    assert.equal(a.node("recover").dataset.action, "move");
    await a.click("recover");
    assert.ok(a.nativeCalls.includes("move_to_applications"));
    assert.deepEqual(a.moveArgs.map(args => ({ ...args })), [{ forSetup: "team" }], "the move carries the space the person chose Connect for");
    assert.equal(a.calls.filter(call => call.op === "install").length, 0);
    // One sentence family with the update path's move (app-update.ts), one native command.
    assert.match(a.node("connection-description").textContent ?? "", /^This copy is running from a disk image or a temporary App Translocation folder\. Move it to Applications to set it up\./);
  } finally { a.dom.window.close(); }
});
test("on a fresh machine the refusal comes at sign-in, and its Move carries no space, so the reopened copy starts at sign-in", async () => {
  const a = await app({ installed: false, installCode: "TRANSIENT_LOCATION" });
  try {
    await a.click("login");
    assert.equal(a.calls.filter(call => call.op === "login").length, 0, "sign-in stops before asking the browser");
    assert.equal(a.node("recover").textContent, "Move to Applications");
    await a.click("recover");
    assert.equal(a.moveArgs.length, 1);
    assert.equal(a.moveArgs[0]!.forSetup, undefined, "no space is chosen yet, so no setup record is written");
  } finally { a.dom.window.close(); }
});
test("a relocated reopen continues the setup the person chose", async () => {
  const a = await app({ installed: false, relocated: "team" });
  try {
    assert.equal(a.calls.filter(call => call.op === "install").length, 1);
    assert.equal(a.calls.filter(call => call.op === "setup").length, 1);
    await a.setup();
    assert.equal(a.node("connection-title").textContent, "This computer is connected");
  } finally { a.dom.window.close(); }
});
for (const code of ["MOVE_DESTINATION_EXISTS", "MOVE_REOPEN_FAILED"]) test(`a move that fails with ${code} offers one Open Cotal from Applications, which opens that copy once`, async () => {
  const a = await app({ installed: true, setupCode: "TRANSIENT_LOCATION", moveFails: `${code}: native sentence` });
  try {
    await a.click("connect");
    await a.setup();
    await a.click("recover");
    assert.equal(a.node("connection-title").textContent, refusalView(code).title, "the code's own screen, not the generic retry");
    assert.equal(a.node("recover").hidden, false);
    assert.equal(a.node("recover").textContent, "Open Cotal from Applications");
    const moves = a.nativeCalls.filter(call => call === "move_to_applications").length;
    await a.click("recover");
    assert.equal(a.nativeCalls.filter(call => call === "open_installed_app").length, 1, "the copy in Applications is opened once");
    assert.equal(a.nativeCalls.filter(call => call === "move_to_applications").length, moves, "nothing is copied or replaced");
  } finally { a.dom.window.close(); }
});
test("Open Cotal from Applications with nothing there says so and offers Move, never Open again", async () => {
  const a = await app({ installed: true, setupCode: "TRANSIENT_LOCATION", moveFails: "MOVE_REOPEN_FAILED: x", openFails: "MOVE_INSTALLED_MISSING: x" });
  try {
    await a.click("connect"); await a.setup();
    await a.click("recover");
    await a.click("recover");
    assert.equal(a.node("connection-title").textContent, "Cotal isn't in Applications");
    assert.equal(a.node("recover").textContent, "Move to Applications");
  } finally { a.dom.window.close(); }
  const stuck = await app({ installed: true, setupCode: "TRANSIENT_LOCATION", moveFails: "MOVE_DESTINATION_EXISTS: x", openFails: "MOVE_OPEN_FAILED: x" });
  try {
    await stuck.click("connect"); await stuck.setup();
    await stuck.click("recover");
    await stuck.click("recover");
    assert.match(stuck.node("connection-description").textContent ?? "", /Open it from Applications in Finder\./);
    assert.equal(stuck.node("recover").hidden, true, "no button that cannot work");
  } finally { stuck.dom.window.close(); }
});
test("a reopen without setup's record (the launch offer's move, or --relocated typed by hand) waits for Connect", async () => {
  const a = await app({ installed: false });
  try {
    assert.equal(a.calls.filter(call => call.op === "install").length, 0, "no service is set up by itself");
    assert.equal(a.calls.filter(call => call.op === "setup").length, 0, "no space is connected by itself");
  } finally { a.dom.window.close(); }
  // A record for another space restarts the service the person chose to set up, but connects only that space.
  const other = await app({ installed: false, relocated: "another-space" });
  try { assert.equal(other.calls.filter(call => call.op === "setup").length, 0, "a space the person didn't choose is not connected"); }
  finally { other.dom.window.close(); }
});
test("SEATS_ACTIVE retains diagnostics and retries setup", async () => {
  const setupCode = "SEATS_ACTIVE";
  const a = await app({ installed: true, setupCode });
  try {
    await a.click("connect"); await a.setup();
    assert.equal(a.node("recovery-panel").hidden, false);
    assert.equal(a.node<HTMLDetailsElement>("details").open, true);
    assert.match(a.node("refusal-detail").textContent!, new RegExp(setupCode));
    a.options.setupCode = undefined; await a.click("recover"); await a.setup();
    assert.equal(a.node("connection-title").textContent, "This computer is connected");
  } finally { a.dom.window.close(); }
});

test("empty catalog, pending approval, offline and version mismatch expose recovery", async () => {
  for (const options of [{ count: 0 }, { installed: true, serviceState: "approval-pending" }, { installed: true, statusError: true }, { installed: true, mismatch: true }]) {
    const a = await app(options);
    try {
      if (options.count === 0) { await a.click("login"); await a.login(); }
      if (options.serviceState === "approval-pending") {
        assert.equal(a.node("connection-title").textContent, "Waiting for owner approval");
        assert.ok(a.doc.querySelector('[data-testid="approval-pending"]'));
        assert.equal(a.node("apps-panel").hidden, true);
        assert.equal(a.node("dashboard").hidden, true);
        assert.equal(a.node("recovery-panel").hidden, true);
        assert.match(a.node("connected-spaces").textContent!, /Waiting for (?:the space )?owner (?:to approve|approval)/);
        assert.equal(a.doc.querySelector(".connection-card")!.classList.contains("has-refusal"), false);
        continue;
      }
      if (options.mismatch) {
        // The service is older than the app: nothing to press on the main screen. The card and its button are in Settings and work.
        assert.equal(a.node("recovery-panel").hidden, true);
        assert.notEqual(a.node("connection-title").textContent, "Cotal was updated", "no space is confirmed here, so the normal rules decide the title");
        await a.click("view-settings");
        assert.equal(a.node("settings-service-row").hidden, false);
        assert.match(a.node("settings-service-copy").textContent ?? "", /Cotal was updated/);
        assert.equal(a.node("settings-service-fix").textContent, "Restart background service");
        const before = a.calls.length; await a.click("settings-service-fix"); assert.ok(a.calls.length > before, "the Settings button works");
        continue;
      }
      assert.equal(a.node("recovery-panel").hidden, false);
      assert.equal(a.node<HTMLButtonElement>("recover").disabled, false);
      const calls = a.calls.length; await a.click("recover"); assert.ok(a.calls.length > calls);
    } finally { a.dom.window.close(); }
  }
});

test("reduced motion turns off the loading spinner and app progress animation", () => {
  const css = readFileSync(new URL("../src/style.css", import.meta.url), "utf8");
  const components = readFileSync(new URL("../src/components.css", import.meta.url), "utf8");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.icon-spinner\s*\{\s*animation: none;/);
  assert.match(components, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.app-bar::before\s*\{\s*animation: none;/);
});
test("unknown and service-only states cannot claim launch readiness", async () => {
  for (const serviceState of ["connected", "unknown-new-state"]) {
    const a = await app({ installed: true, serviceState });
    try { assert.equal(a.node("connected-panel").hidden, true); assert.equal(a.node<HTMLButtonElement>("dashboard").disabled, true); }
    finally { a.dom.window.close(); }
  }
});

test("linked space missing from discovered spaces shows an unavailable notice and chooser", async () => {
  const a = await app({ link: `cotal://connect?idp=${encodeURIComponent(COTAL_CLOUD_IDP)}&space=missing_space`, count: 2 });
  try {
    await a.click("login"); await a.login();
    assert.equal(a.node("space-panel").hidden, false);
    assert.match(a.node("notice").textContent ?? "", /The requested space is not available to this account/);
  } finally { a.dom.window.close(); }
});

for (const idpUrl of [COTAL_CLOUD_IDP, "https://example.com/api/auth"]) {
  test(`signed-out computer account signs back in to ${idpUrl} and restores enabled spaces`, async () => {
    const a = await app({
      installed: true,
      count: 0,
      provider: idpUrl,
      account: { idpUrl, sub: undefined, mode: "signed-out", hostSupport: "unknown", spaces: [] },
    });
    try {
      assert.equal(a.node("connection-title").textContent, "You signed out");
      assert.equal(a.node("connection-description").textContent, "Sign in to use this computer from your spaces again.");
      assert.equal(a.node("sign-in-again").hidden, false);
      assert.equal(a.node("sign-in-again").textContent, "Sign in");
      assert.equal(a.node("dashboard").hidden, true);
      assert.equal(a.node("another-space").hidden, true);
      assert.equal(a.node("sidebar-status-word").textContent, "Needs you");
      assert.equal(a.node("sidebar-status-dot").dataset.tone, "problem");
      a.options.account = {
        idpUrl,
        sub: "user-1",
        mode: "account",
        hostSupport: "supported",
        spaces: [{ space: "team", label: "My team", desired: true, observed: "connected" }],
      };
      a.connect();
      a.options.count = 1;
      await a.click("sign-in-again");
      const logins = a.calls.filter(r => r.op === "login");
      assert.equal(logins.length, 1);
      assert.equal(logins[0]?.idp, idpUrl);
      await a.login();
      assert.equal(a.node("connection-title").textContent, "This computer is connected");
      assert.equal(a.node("sidebar-status-word").textContent, "Working");
      assert.equal(a.node("sidebar-status-dot").dataset.tone, "ok");
    } finally { a.dom.window.close(); }
  });
}

const logoutAccountFixture = { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [] };
function logoutReviewFixture(idp = COTAL_CLOUD_IDP, mode = "ordinary", spaces: unknown[] = []) {
  return { kind: "logout-review", idp, mode, account: { kind: "signed-in", owner: "a".repeat(64) }, spaces };
}
const logoutReviewAgent = { id: "uid_writer", name: "Writer", application: "codex" };

const blockedFolder = { path: ".", kind: "folder", from: "0200", to: "0700" };
const blockedFile = { path: "daemon/idp-sessions.json", kind: "file", from: "0200", to: "0600" };
const accessRefusal = (targets: unknown[]) => ({ error: { code: "DEPENDENCY_UNAVAILABLE", detail: { file: "session", fix: "permissions" }, repair: { targets } } });
const repairResult = (...targets: unknown[]) => ({ kind: "logout-repair", targets });

for (const signOut of [false, true]) test(`Fix access asks about a newly visible file before ${signOut ? "confirming sign-out" : "canceling sign-out"}`, async () => {
  let repaired = 0;
  const a = await app({ installed: true, connected: true, platform: "linux", account: logoutAccountFixture,
    serviceControl: r => r.op === "logout-review" ? repaired === 0 ? accessRefusal([blockedFolder]) : repaired === 1 ? accessRefusal([blockedFile]) : logoutReviewFixture()
      : r.op === "logout-repair" ? repairResult({ ...(++repaired === 1 ? blockedFolder : blockedFile), outcome: "changed" }) : undefined });
  try {
    await a.click("view-settings"); await a.click("settings-signout");
    assert.equal(a.node("account-confirm-title").textContent, "Let Cotal read its files again?");
    assert.equal(a.node("account-confirm-copy").textContent, "Cotal can’t open these items, so it can’t sign out. This changes who can open them on this computer. It doesn’t sign you out.");
    assert.equal(a.node("account-confirm-spaces").textContent, "Cotal folder: your account can open it again");
    assert.equal(a.node("account-confirm").textContent, "Fix access");
    await a.click("account-confirm");
    assert.match(a.node("account-confirm-copy").textContent ?? "", /^Cotal found more items it can’t open\./);
    assert.equal(a.node("account-confirm-spaces").textContent, `${blockedFile.path}: your account can read it again`);
    assert.equal(a.doc.activeElement, a.node("account-confirm-title"));
    await a.click("account-confirm");
    assert.equal(a.node("account-confirm").textContent, "Sign out");
    assert.deepEqual(structuredClone(a.calls.filter(r => r.op === "logout-repair")), [blockedFolder, blockedFile].map(target => ({ op: "logout-repair", idp: COTAL_CLOUD_IDP, targets: [target] })));
    assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
    await a.click(signOut ? "account-confirm" : "account-cancel");
    assert.equal(a.calls.filter(r => r.op === "logout").length, signOut ? 1 : 0);
    if (!signOut) assert.equal(a.node("account-outcome").textContent, "Cotal can read its files again. You’re still signed in.");
  } finally { a.dom.window.close(); }
});

test("Cancel on the access question and a late access refusal never send a repair", async () => {
  let release!: (value: Record<string, unknown>) => void;
  const answer = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  let reads = 0;
  const a = await app({ installed: true, connected: true, platform: "linux", account: logoutAccountFixture,
    serviceControl: r => r.op === "logout-review" ? ++reads === 1 ? answer : accessRefusal([blockedFile]) : undefined });
  try {
    await a.click("view-settings"); await a.click("settings-signout"); await a.click("account-cancel");
    release(accessRefusal([blockedFile])); await settle();
    assert.equal(a.node("account-confirmation").hidden, true);
    await a.click("settings-signout");
    assert.equal(a.node("account-confirm").textContent, "Fix access");
    await a.click("account-cancel");
    assert.equal(a.doc.activeElement, a.node("settings-signout"));
    assert.equal(a.calls.filter(r => r.op === "logout" || r.op === "logout-repair").length, 0);
  } finally { a.dom.window.close(); }
});

test("an access repair completed before the sign-out review can be canceled while that review is pending", async () => {
  let release!: (value: Record<string, unknown>) => void;
  const secondRead = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  let reads = 0;
  const a = await app({ installed: true, connected: true, platform: "linux", account: logoutAccountFixture,
    serviceControl: r => r.op === "logout-review" ? ++reads === 1 ? accessRefusal([blockedFile]) : secondRead
      : r.op === "logout-repair" ? repairResult({ ...blockedFile, outcome: "changed" }) : undefined });
  try {
    await a.click("view-settings"); await a.click("settings-signout"); await a.click("account-confirm");
    assert.equal(a.node<HTMLButtonElement>("account-confirm").disabled, true);
    await a.click("account-cancel");
    release(logoutReviewFixture()); await settle();
    assert.equal(a.node("account-confirmation").hidden, true);
    assert.equal(a.node("account-outcome").textContent, "Cotal can read its files again. You’re still signed in.");
    assert.equal(a.doc.activeElement, a.node("account-outcome"));
    assert.equal(a.calls.filter(r => r.op === "logout-repair").length, 1);
    assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
  } finally { a.dom.window.close(); }
});

test("signed-out cleanup is shown as signed out, with Repair, rather than a retry of sign-out", async () => {
  const a = await app({ installed: true, connected: true, account: logoutAccountFixture,
    logoutError: { code: "OPERATION_PARTIAL", changed: [{ kind: "local-login", idp: COTAL_CLOUD_IDP, cleared: true }] } });
  try {
    await a.click("view-settings"); await a.click("settings-signout"); await a.click("account-confirm");
    assert.equal(a.node("account-outcome").textContent, "You’re signed out on this computer. Cotal still has to clean up after some of your spaces.");
    assert.equal(a.node("account-outcome-retry").textContent, "Repair");
    await a.click("account-outcome-retry");
    assert.ok(a.calls.some(r => r.op === "repair-plan"));
    assert.equal(a.calls.filter(r => r.op === "logout").length, 1);
  } finally { a.dom.window.close(); }
});

for (const mode of ["show", "cancel", "apply"] as const) test(`Repair plan names the file and its access change: ${mode}`, async () => {
  const digest = "e".repeat(64);
  const step = { step: "sign-out-cleanup", outcome: "fix", found: "Some spaces still need cleaning up.", consent: "fix-file-access", access: blockedFile };
  const a = await app({ installed: true, connected: true, platform: "linux", account: logoutAccountFixture,
    serviceControl: r => r.op === "repair-plan" ? { digest, steps: [step] }
      : r.op === "repair-apply" ? { repaired: true, steps: [{ ...step, changed: "Cotal finished cleaning up after sign-out." }] } : undefined });
  try {
    await a.click("view-settings"); await a.click("settings-repair");
    assert.match(a.node("repair-steps").textContent ?? "", /daemon\/idp-sessions\.json: your account can read it again/);
    assert.match(a.node("repair-consent").textContent ?? "", /changes who can open/i);
    assert.equal(a.calls.filter(r => r.op === "repair-apply").length, 0);
    if (mode === "cancel") await a.click("repair-cancel");
    if (mode === "apply") await a.click("repair-apply");
    const requests = structuredClone(a.calls.filter(r => r.op === "repair-apply"));
    assert.deepEqual(requests, mode === "apply" ? [{ op: "repair-apply", digest, consent: ["fix-file-access"] }] : []);
    assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
  } finally { a.dom.window.close(); }
});

for (const changed of [true, false]) test(`Repair again ${changed ? "shows a file access plan again when its digest changed" : "runs an unchanged file access plan"}`, async () => {
  const [first, second] = ["e", changed ? "f" : "e"].map(digit => digit.repeat(64));
  const step = { step: "sign-out-cleanup", outcome: "fix", found: "Some spaces still need cleaning up.", consent: "fix-file-access", access: blockedFile };
  let plans = 0, applies = 0;
  const a = await app({ installed: true, connected: true, platform: "linux", account: logoutAccountFixture,
    serviceControl: r => r.op === "repair-plan" ? { digest: ++plans === 1 ? first : second, steps: [step] }
      : r.op !== "repair-apply" ? undefined
        : ++applies === 1 ? { repaired: false, steps: [], remaining: [step] } : { repaired: true, steps: [{ ...step, changed: "Cotal finished cleaning up after sign-out." }] } });
  const digests = () => a.calls.filter(r => r.op === "repair-apply").map(r => (r as { digest?: string }).digest);
  try {
    await a.click("view-settings"); await a.click("settings-repair"); await a.click("repair-apply");
    assert.deepEqual(digests(), [first]);
    const again = a.node("repair-steps").querySelector("button");
    assert.equal(again?.textContent, "Repair again");
    again!.click(); await settle();
    assert.equal(plans, 2);
    if (changed) {
      assert.deepEqual(digests(), [first], "nothing runs before the person approves the new plan");
      assert.match(a.node("repair-steps").textContent ?? "", /daemon\/idp-sessions\.json: your account can read it again/);
      assert.match(a.node("repair-consent").textContent ?? "", /changes who can open/i);
      await a.click("repair-apply");
    }
    assert.deepEqual(digests(), [first, second]);
  } finally { a.dom.window.close(); }
});

for (const result of ["changed-list", "partial", "unknown", "lost"] as const) test(`Fix access handles ${result} without silently retrying`, async () => {
  const first = [blockedFolder, blockedFile];
  const a = await app({ installed: true, connected: true, platform: "linux", account: logoutAccountFixture,
    serviceControl: r => {
      if (r.op === "logout-review") return r.localOnly ? logoutReviewFixture(r.idp, "local-only") : accessRefusal(first);
      if (r.op !== "logout-repair") return;
      if (result === "changed-list") return { error: { code: "REVIEW_REQUIRED", repair: { targets: [blockedFile] } } };
      if (result === "unknown") return { error: { code: "UNKNOWN_OP" } };
      if (result === "lost") throw new Error("fixture transport closed");
      return repairResult({ ...blockedFolder, outcome: "changed" }, { ...blockedFile, outcome: "not-changed" });
    } });
  try {
    await a.click("view-settings"); await a.click("settings-signout"); await a.click("account-confirm");
    assert.equal(a.calls.filter(r => r.op === "logout-repair").length, 1);
    assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
    if (result === "changed-list") {
      assert.match(a.node("account-confirm-copy").textContent ?? "", /^These items changed since you were asked\. Nothing was changed\./);
      assert.equal(a.doc.activeElement, a.node("account-confirm-title"));
      assert.equal(a.node("account-confirm-spaces").textContent, `${blockedFile.path}: your account can read it again`);
      await a.click("account-cancel");
    } else {
      assert.equal(a.doc.activeElement, a.node("account-outcome"));
      assert.equal(a.node("account-outcome-retry").textContent, result === "unknown" ? "Restart background service" : "Check again");
      if (result === "lost") assert.equal(a.node("account-outcome").textContent, "Cotal couldn’t confirm whether it changed access. Check again to see what it can open now.");
      if (result === "unknown") assert.equal(a.node("account-outcome").textContent, "Cotal can’t show what signing out stops until its background service restarts. Restart it, then sign out again. Nothing was stopped or signed out.");
      if (result === "partial") {
        assert.equal(a.node("account-outcome").textContent, `Changed\nCotal folder\n\nNot changed\n${blockedFile.path}`);
        assert.equal(a.node("account-outcome-local").hidden, false);
        await a.click("account-outcome-retry");
        assert.equal(a.node("account-confirm").textContent, "Fix access");
        await a.click("account-confirm");
        await a.click("account-outcome-local");
        assert.equal(a.node("account-confirm").textContent, "Sign out on this computer only");
      }
    }
    assert.equal(a.calls.filter(r => r.op === "logout-repair").length, result === "partial" ? 2 : 1);
    assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
  } finally { a.dom.window.close(); }
});

test("Sign out waits for the service's review before allowing confirmation", async () => {
  let release!: (review: Record<string, unknown>) => void;
  const review = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  const a = await app({ installed: true, connected: true,
    account: logoutAccountFixture,
    serviceControl: request => request.op === "logout-review" ? review : undefined });
  try {
    await a.click("view-settings");
    await a.click("settings-signout");
    assert.equal(a.node<HTMLButtonElement>("account-confirm").disabled, true, "confirmation must wait for the review");
    const pending = [...a.doc.querySelectorAll('[role="status"][data-action-progress]')];
    assert.deepEqual(pending.map(node => [node.id, node.textContent, node.hasAttribute("data-progress-spinner")]), [["action-progress", "Checking which agents are running…", true]]);
    assert.equal(a.node("account-confirm-copy").nextElementSibling, pending[0], "the sentence stands in the question");
    assert.equal(a.node("account-confirm-copy").textContent, "");
    assert.equal(a.node("account-confirm").getAttribute("aria-describedby"), "action-progress");
    assert.equal(a.node("account-cancel"), a.dom.window.document.activeElement);
    release(logoutReviewFixture());
    await settle();
    assert.equal(a.doc.querySelector("[data-action-progress]"), null);
    assert.notEqual(a.node("account-confirm-copy").textContent, "");
    assert.equal(a.node<HTMLButtonElement>("account-confirm").disabled, false);
    assert.equal(a.node("account-confirm").hasAttribute("aria-describedby"), false);
    assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
  } finally { a.dom.window.close(); }
});

for (const cancel of ["Cancel", "Escape"]) test(`Sign out ignores old reviews after ${cancel} and refuses a current review for the wrong ${cancel === "Cancel" ? "provider" : "mode"}`, async () => {
  const reads: ((review: Record<string, unknown>) => void)[] = [];
  const a = await app({ installed: true, connected: true, account: logoutAccountFixture,
    serviceControl: r => r.op === "logout-review" ? new Promise(resolve => reads.push(resolve)) : undefined });
  try {
    await a.click("view-settings");
    await a.click("settings-signout");
    assert.equal(a.node<HTMLButtonElement>("account-confirm").disabled, true);
    if (cancel === "Cancel") await a.click("account-cancel");
    else a.node("account-cancel").dispatchEvent(new a.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(a.node("account-confirmation").hidden, true);
    assert.equal(a.doc.querySelector("[data-action-progress]"), null, "the sentence goes with the question");
    assert.equal(a.dom.window.document.activeElement, a.node("settings-signout"));
    reads[0]!(logoutReviewFixture());
    await settle();
    assert.equal(a.node("account-confirmation").hidden, true);

    await a.click("settings-signout");
    await a.click("account-cancel");
    await a.click("settings-signout");
    reads[1]!(logoutReviewFixture());
    await settle();
    assert.equal(a.doc.querySelectorAll("[data-action-progress]").length, 1, "an old answer leaves the current sentence");
    assert.equal(a.node<HTMLButtonElement>("account-confirm").disabled, true);
    reads[2]!({ ...logoutReviewFixture(), ...(cancel === "Cancel" ? { idp: "https://example.com/api/auth" } : { mode: "local-only" }) });
    await settle();
    assert.equal(a.node("account-confirmation").hidden, true);
    assert.equal(a.node("account-outcome").textContent, "Cotal couldn’t read the sign-out review. Nothing was stopped or signed out.");
    assert.equal(a.node("account-outcome-retry").hidden, false);
    assert.equal(a.node("account-outcome-retry").textContent, "Try again");
    assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
  } finally { a.dom.window.close(); }
});

for (const withRows of [true, false]) test(`REVIEW_REQUIRED ${withRows ? "shows fresh rows" : "reads fresh rows"} and waits for a new press`, async () => {
  const earlier = logoutReviewFixture(COTAL_CLOUD_IDP, "ordinary", [{ space: "team", agents: [logoutReviewAgent] }, { space: "ops", agents: null }]);
  const fresh = logoutReviewFixture(COTAL_CLOUD_IDP, "ordinary", [{ space: "team", agents: [{ id: "uid_new", name: "New writer", application: "codex" }] }]);
  let logouts = 0, reads = 0;
  const a = await app({ installed: true, connected: true, account: logoutAccountFixture,
    serviceControl: r => r.op === "logout-review" ? (++reads === 1 ? earlier : fresh) : undefined,
    logoutError: () => ++logouts === 1 ? { code: "REVIEW_REQUIRED", ...(withRows ? { review: fresh } : {}) } : undefined });
  try {
    await a.click("view-settings");
    await a.click("settings-signout");
    assert.match(a.node("account-confirm-copy").textContent ?? "", /Writer \(Codex\).*running in ops/);
    await a.click("account-confirm");
    assert.deepEqual(structuredClone(a.calls.filter(r => r.op === "logout")), [{ op: "logout", idp: COTAL_CLOUD_IDP, stopAgents: true, reviewed: {
      idp: COTAL_CLOUD_IDP, mode: "ordinary", account: earlier.account, spaces: [{ space: "team", agents: ["uid_writer"] }, { space: "ops", agents: null }],
    } }]);
    assert.equal(a.node("account-confirmation").hidden, false);
    assert.equal(a.dom.window.document.activeElement, a.node("account-confirm-title"));
    assert.match(a.node("account-confirm-copy").textContent ?? "", /^Review which agents will stop before you sign out\. Nothing was stopped or signed out\. Signing out stops 1 running agent \(New writer \(Codex\)\)/);
    assert.equal(reads, withRows ? 1 : 2);
    await settle();
    assert.equal(logouts, 1);
    await a.click("account-confirm");
    assert.equal(logouts, 2);
    const updated = a.calls.filter(r => r.op === "logout")[1]?.reviewed;
    assert.ok(updated && "spaces" in updated);
    assert.deepEqual(structuredClone(updated.spaces), [{ space: "team", agents: ["uid_new"] }]);
    assert.equal(a.node("connection-title").textContent, "You signed out");
  } finally { a.dom.window.close(); }
});

test("Try again sends the review already shown exactly once", async () => {
  let attempts = 0;
  const a = await app({ installed: true, connected: true, account: logoutAccountFixture,
    serviceControl: r => r.op === "logout-review" ? logoutReviewFixture(COTAL_CLOUD_IDP, "ordinary", [{ space: "team", agents: [logoutReviewAgent] }]) : undefined,
    logoutError: () => ++attempts === 1 ? { code: "LOGIN_IN_PROGRESS", message: "Another sign-in or sign-out is already in progress." } : undefined });
  try {
    await a.click("view-settings");
    await a.click("settings-signout");
    assert.match(a.node("account-confirm-copy").textContent ?? "", /Writer \(Codex\)/);
    await a.click("account-confirm");
    assert.equal(a.node("account-outcome-retry").textContent, "Try again");
    await a.click("account-outcome-retry");
    const logouts = a.calls.filter(r => r.op === "logout");
    assert.equal(logouts.length, 2);
    assert.deepEqual(logouts[1], logouts[0]);
    assert.equal(a.calls.filter(r => r.op === "logout-review").length, 1);
    assert.equal(a.node("connection-title").textContent, "You signed out");
    assert.notEqual(a.dom.window.document.activeElement, a.dom.window.document.body);
  } finally { a.dom.window.close(); }
});

for (const code of ["UNKNOWN_OP", "UNKNOWN_FIELD", "VERSION_MISMATCH", "LOGIN_IN_PROGRESS"]) test(`A ${code} review refusal never sends sign-out`, async () => {
  const old = code !== "LOGIN_IN_PROGRESS";
  const a = await app({ installed: true, connected: true, account: logoutAccountFixture,
    serviceControl: r => r.op === "logout-review" ? { error: { code, message: "Another sign-in or sign-out is already in progress." } }
      : r.op === "service" ? runningService
      : r.op === "restart" ? { state: r.confirm ? "restarted" : "needs-confirm", lines: [] } : undefined });
  try {
    await a.click("view-settings");
    await a.click("settings-signout");
    assert.equal(a.node("account-confirmation").hidden, true);
    assert.equal(a.node("account-outcome").textContent, old ? "Cotal can’t show what signing out stops until its background service restarts. Restart it, then sign out again. Nothing was stopped or signed out." : "Another sign-in or sign-out is already in progress.");
    assert.equal(a.dom.window.document.activeElement, a.node("account-outcome"));
    assert.equal(a.node("account-outcome-retry").hidden, false);
    assert.equal(a.node("account-outcome-retry").textContent, old ? "Restart background service" : "Try again");
    if (old) {
      assert.equal(a.calls.some(r => r.op === "restart"), false);
      await a.click("account-outcome-retry");
      assert.equal(a.node("service-manage-confirmation").hidden, false);
      assert.equal(a.calls.some(r => r.op === "restart" && r.confirm), false);
      await a.click("service-manage-confirm");
      assert.equal(a.calls.filter(r => r.op === "restart" && r.confirm).length, 1);
      assert.equal(a.calls.filter(r => r.op === "logout-review").length, 1);
    } else {
      await a.click("account-outcome-retry");
      assert.equal(a.calls.filter(r => r.op === "logout-review").length, 2);
    }
    assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
  } finally { a.dom.window.close(); }
});

for (const state of ["different owner", "absent", "different owner on retry"] as const) test(`REVIEW_REQUIRED for ${state} closes the question and refreshes the account`, async () => {
  const first = logoutReviewFixture(COTAL_CLOUD_IDP, "ordinary", [{ space: "team", agents: [logoutReviewAgent] }]);
  const absent = state === "absent";
  const retry = state === "different owner on retry";
  const fresh = { ...first, account: absent ? { kind: "absent" } : { kind: "signed-in", owner: "b".repeat(64) } };
  let attempts = 0;
  const a = await app({ installed: true, connected: true, account: logoutAccountFixture,
    serviceControl: r => r.op === "logout-review" ? first : undefined,
    logoutError: () => ++attempts === 1 && retry ? { code: "LOGIN_IN_PROGRESS" } : { code: "REVIEW_REQUIRED", review: fresh } });
  try {
    await a.click("view-settings");
    await a.click("settings-signout");
    assert.match(a.node("account-confirm-copy").textContent ?? "", /Writer \(Codex\)/);
    const reads = a.calls.filter(r => r.op === "spaces").length;
    await a.click("account-confirm");
    if (retry) await a.click("account-outcome-retry");
    assert.equal(a.node("account-confirmation").hidden, true);
    assert.equal(a.node("account-outcome-retry").hidden, true);
    assert.equal(a.node("account-outcome").textContent, absent ? "This account is already signed out on this computer. Nothing was stopped." : "A different account is signed in now. Nothing was stopped or signed out. Check the account, then sign out again.");
    assert.equal(a.dom.window.document.activeElement, a.node("account-outcome"));
    assert.ok(a.calls.filter(r => r.op === "spaces").length > reads);
    assert.equal(a.calls.filter(r => r.op === "logout-review").length, 1);
    assert.equal(a.calls.filter(r => r.op === "logout").length, retry ? 2 : 1);
    assert.doesNotMatch(a.dom.window.document.body.textContent ?? "", /a{64}|b{64}|user-1/);
  } finally { a.dom.window.close(); }
});

test("an older saved sign-in without an account gets its plain refusal and no local-only offer", async () => {
  const message = "This saved sign-in is from an older version of Cotal and doesn't say which account it belongs to. Sign in again, then sign out. Nothing was stopped or signed out.";
  for (const localOnly of [false, true]) {
    const a = await app({ installed: true, connected: true, account: logoutAccountFixture,
      serviceControl: r => r.op !== "logout-review" ? undefined : localOnly && !r.localOnly
        ? { error: { code: "DEPENDENCY_UNAVAILABLE", detail: { file: "session", fix: "permissions" } } }
        : { error: { code: "SCHEMA_INVALID", message } } });
    try {
      await a.click("view-settings");
      await a.click("settings-signout");
      if (localOnly) await a.click("account-outcome-retry");
      assert.equal(a.node("account-confirmation").hidden, true);
      assert.equal(a.node("account-outcome").textContent, message);
      const action = a.node("account-outcome-retry");
      assert.ok(action.hidden || action.textContent === "Try again");
      if (localOnly) assert.equal(action.hidden, true);
      assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
    } finally { a.dom.window.close(); }
  }
});

test("signing out while the background service was stopped by the user leaves the service stopped and clears sign-in", async () => {
  const a = await app({
    installed: true,
    connected: true,
    account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", label: "My team", desired: true, observed: "connected" }] },
  });
  try {
    await a.stopByYou();
    await a.tick();
    assert.equal(a.node("sidebar-status-word").textContent, "Needs you");
    assert.equal(a.node("connection-title").textContent, "The background service is stopped");
    await a.click("view-settings");
    assert.equal(a.node<HTMLButtonElement>("settings-signout").disabled, false);
    await a.click("settings-signout");
    await a.click("account-confirm");
    assert.equal(a.calls.some(r => r.op === "start" || r.op === "install"), false);
    assert.equal(a.calls.some(r => r.op === "logout"), true);
    assert.equal(a.node("sidebar-status-word").textContent, "Needs you");
    await a.click("view-settings");
    assert.equal(a.node<HTMLButtonElement>("settings-signout").disabled, true);
    await a.click("view-connection");
    await a.click("recover");
    assert.equal(a.node("connection-title").textContent, "You signed out");
    assert.equal(a.node("sidebar-status-word").textContent, "Needs you");
    assert.equal(a.node("sign-in-again").hidden, false);
  } finally { a.dom.window.close(); }
});

test("sign-out review permissions refusal offers a separately reviewed local-only sign-out and does not loop on failure", async () => {
  for (const file of ["account-spaces", "meshes", "daemon", "session"] as const) {
    const a = await app({
      installed: true,
      connected: true,
      account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", label: "My team", desired: true, observed: "connected" }] },
      serviceControl: r => r.op !== "logout-review" ? undefined : r.localOnly
        ? logoutReviewFixture(r.idp, "local-only", [{ space: "local-team", agents: [logoutReviewAgent] }])
        : { error: { code: "DEPENDENCY_UNAVAILABLE", message: "Cotal can't read one of its files on this computer, so it couldn't sign out.", detail: { file, fix: "permissions" } } },
    });
    try {
      await a.click("view-settings");
      await a.click("settings-signout");
      assert.equal(a.node("account-outcome").textContent, "Cotal can't read one of its files on this computer, so it couldn't sign out.");
      assert.equal(a.node("account-outcome-retry").hidden, false);
      assert.equal(a.node("account-outcome-retry").textContent, "Sign out on this computer only");
      assert.equal(a.node("account-outcome-details").hidden, true);
      await a.click("account-outcome-retry");
      assert.match(a.node("account-confirm-copy").textContent ?? "", /This stops 1 running agent \(Writer \(Codex\)\)/);
      assert.deepEqual(structuredClone(a.calls.filter(r => r.op === "logout-review")), [{ op: "logout-review", idp: COTAL_CLOUD_IDP }, { op: "logout-review", idp: COTAL_CLOUD_IDP, localOnly: true }]);
      assert.equal(a.calls.filter(r => r.op === "logout").length, 0);
      await a.click("account-confirm");
      const logouts = a.calls.filter(r => r.op === "logout");
      assert.equal(logouts.length, 1);
      assert.equal(logouts[0]?.localOnly, true);
      const local = logouts[0]?.reviewed;
      assert.ok(local && "spaces" in local);
      assert.deepEqual(structuredClone(local.spaces), [{ space: "local-team", agents: ["uid_writer"] }]);
      assert.equal(a.node("connection-title").textContent, "You signed out");
    } finally { a.dom.window.close(); }
  }
  const failedLocal = await app({
    installed: true,
    connected: true,
    account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", label: "My team", desired: true, observed: "connected" }] },
    serviceControl: r => r.op === "logout-review" && !r.localOnly ? { error: { code: "DEPENDENCY_UNAVAILABLE", message: "Cotal can't read one of its files on this computer, so it couldn't sign out.", detail: { file: "account-spaces", fix: "permissions" } } } : undefined,
    logoutError: { code: "DEPENDENCY_UNAVAILABLE", message: "Cotal couldn't clear its saved sign-in on this computer, so you're still signed in.", detail: { file: "session", localOnlyFailed: true } },
  });
  try {
    await failedLocal.click("view-settings");
    await failedLocal.click("settings-signout");
    await failedLocal.click("account-outcome-retry");
    await failedLocal.click("account-confirm");
    assert.equal(failedLocal.node("account-outcome").textContent, "Cotal couldn't clear its saved sign-in on this computer, so you're still signed in.");
    assert.equal(failedLocal.node("account-outcome-retry").hidden, true);
    assert.equal(failedLocal.node("account-outcome-back").hidden, false);
    assert.equal(failedLocal.node("account-outcome-back").textContent, "Done");
  } finally { failedLocal.dom.window.close(); }
});

test("sign-out damaged local files offer Sign out on this computer only with explicit confirmation and never move files", async () => {
  for (const [file, expectedSummary, expectedConfirm] of [
    ["account-spaces", "Cotal's list of your spaces on this computer is damaged, so it can't disconnect them.", "This disconnects your spaces on this computer. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud."],
    ["meshes", "Cotal's list of your spaces on this computer is damaged, so it can't disconnect them.", "This disconnects your spaces on this computer. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud."],
    ["daemon", "The background service's records on this computer are damaged, so Cotal can't disconnect your spaces.", "This disconnects your spaces on this computer. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud."],
    ["session", "Cotal's saved sign-in on this computer is damaged, so it can't sign you out of your account.", "This disconnects your spaces on this computer. It does not revoke your sign-in at Cotal Cloud."],
  ] as const) {
    const a = await app({
      installed: true,
      connected: true,
      account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", label: "My team", desired: true, observed: "connected" }] },
      serviceControl: r => r.op === "logout-review" && !r.localOnly ? { error: { code: file === "session" ? "SCHEMA_INVALID" : "DEPENDENCY_UNAVAILABLE", message: expectedSummary, detail: { file, fix: "damaged" } } } : undefined,
    });
    try {
      await a.click("view-settings");
      await a.click("settings-signout");
      assert.equal(a.node("account-outcome").textContent, expectedSummary);
      assert.equal(a.node("account-outcome-retry").hidden, false);
      assert.equal(a.node("account-outcome-retry").textContent, "Sign out on this computer only");
      await a.click("account-outcome-retry");
      assert.equal(a.node("account-confirmation").hidden, false);
      assert.equal(a.node("account-confirm-copy").textContent, expectedConfirm);
      assert.equal(a.node("account-confirm").textContent, "Sign out on this computer only");
      await a.click("account-confirm");
      const logouts = a.calls.filter(r => r.op === "logout") as (Request & Record<string, unknown>)[];
      assert.equal(logouts.length, 1);
      assert.equal(logouts[0]?.localOnly, true);
      assert.equal(a.node("connection-title").textContent, "You signed out");
      assert.equal(a.node("notice").textContent, "Signed out on this computer. Your provider session was not revoked.");
    } finally { a.dom.window.close(); }
  }
  const unknownPairApp = await app({
    installed: true,
    connected: true,
    account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", label: "My team", desired: true, observed: "connected" }] },
    serviceControl: r => r.op === "logout-review" ? { error: { code: "UNSUPPORTED", message: "Cotal received an unsupported local-state recovery response, so you're still signed in.", detail: { file: "unknown-file", fix: "unknown-fix" } } } : undefined,
  });
  try {
    await unknownPairApp.click("view-settings");
    await unknownPairApp.click("settings-signout");
    assert.equal(unknownPairApp.node("account-outcome").textContent, "Cotal received an unsupported local-state recovery response, so you're still signed in.");
    assert.equal(unknownPairApp.node("account-outcome-retry").hidden, true);
    assert.equal(unknownPairApp.node("account-outcome-back").hidden, false);
    assert.equal(unknownPairApp.node("account-outcome-back").textContent, "Done");
  } finally { unknownPairApp.dom.window.close(); }
});

test("on Windows, unreadable local files never offer Fix and sign out and offer Sign out on this computer only", async () => {
  for (const [file, expectedSummary, expectedConfirm] of [
    ["account-spaces", "Cotal can't read Cotal's list of your spaces on this computer, so it couldn't sign out.", "This disconnects your spaces on this computer. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud."],
    ["meshes", "Cotal can't read Cotal's saved space records on this computer, so it couldn't sign out.", "This disconnects your spaces on this computer. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud."],
    ["daemon", "Cotal can't read Cotal's background service folder on this computer, so it couldn't sign out.", "This disconnects your spaces on this computer. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud."],
    ["session", "Cotal can't read Cotal's saved sign-in on this computer, so it couldn't sign out.", "This disconnects your spaces on this computer. It does not revoke your sign-in at Cotal Cloud."],
  ] as const) {
    const a = await app({
      platform: "win32",
      installed: true,
      connected: true,
      account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", label: "My team", desired: true, observed: "connected" }] },
      serviceControl: r => r.op === "logout-review" && !r.localOnly ? { error: { code: file === "session" ? "SCHEMA_INVALID" : "DEPENDENCY_UNAVAILABLE", message: expectedSummary, detail: { file, fix: "permissions" } } } : undefined,
    });
    try {
      await a.click("view-settings");
      await a.click("settings-signout");
      assert.equal(a.node("account-outcome").textContent, expectedSummary);
      assert.equal(a.node("account-outcome-retry").hidden, false);
      assert.equal(a.node("account-outcome-retry").textContent, "Sign out on this computer only");
      assert.ok(!a.dom.window.document.body.textContent?.includes("Fix and sign out"), "Windows never shows Fix and sign out");
      await a.click("account-outcome-retry");
      assert.equal(a.node("account-confirmation").hidden, false);
      assert.equal(a.node("account-confirm-title").textContent, "Sign out on this computer only?");
      assert.equal(a.node("account-confirm-copy").textContent, expectedConfirm);
      assert.equal(a.node("account-confirm").textContent, "Sign out on this computer only");
      await a.click("account-confirm");
      const logouts = a.calls.filter(r => r.op === "logout") as (Request & Record<string, unknown>)[];
      assert.equal(logouts.length, 1);
      assert.equal(logouts[0]?.fixPermissions, undefined);
      assert.equal(logouts[0]?.localOnly, true);
      assert.equal(a.node("connection-title").textContent, "You signed out");
    } finally { a.dom.window.close(); }
  }
});

function ownerHomeStatus() {
  const live = ["business", "cotal_cloud", "longbow"];
  return {
    state: "ready", version: "0.197.1",
    managers: [
      { space: "cotal_cloud", state: "answering", managerVersion: "0.197.0", instanceId: "instance", connectors: [{ state: "available" }] },
      { space: "demo", state: "refused", hostingIntent: false, lastRefusal: "Manager cleanup identity differs from its recorded instance" },
    ],
    account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [
      { space: "business", desired: true, observed: "connected" },
      { space: "cotal_cloud", desired: true, observed: "connected", machineService: "refused", lastRefusal: "proposal-expired" },
      { space: "longbow", desired: true, observed: "connected" },
      { space: "u_david-farah", desired: true, observed: "removed on this computer" },
      { space: "demo", desired: false, observed: "not-requested", lastRefusal: "disconnect refused; inspect daemon status before retrying" },
    ] },
    agents: [...live.map(space => ({ space, state: "read", agents: [{ name: `agent-${space}`, application: "claude", cwd: "/work", startedAt: "2026-12-01T00:00:00Z", state: "running" }] })), { space: "demo", state: "unreadable" }],
  };
}
for (const fault of ["approval", "remove", "headline", "inventory"] as const) {
  test(`owner Home ${fault}`, async () => {
    const a = await app({ installed: true, appVersion: "0.197.1", homeStatus: ownerHomeStatus() });
    try {
      const row = a.doc.querySelector('[data-space="cotal_cloud"]')!;
      const labels = [...row.querySelectorAll("button")].map(button => button.textContent);
      if (fault === "approval") {
        assert.doesNotMatch(row.textContent!, /Can't connect/);
        assert.ok(labels.includes("Ask again"), row.textContent!);
        assert.match(row.textContent!, /Connected\. The request to approve this computer's background service expired\./);
        assert.doesNotMatch(row.textContent!, /agents in this space keep running/i);
        assert.equal(row.querySelector(".space-word")?.textContent, "Needs you", "the row asks for the person");
        assert.ok(row.querySelector(".dot.error"));
        assert.ok(labels.includes("Remove"), row.textContent!);
        assert.equal(a.node("sidebar-status-word").textContent, "Reconnecting", "the computer does not go red beside a working agent host");
      } else if (fault === "remove") {
        assert.ok(labels.includes("Remove"), row.textContent!);
        assert.deepEqual([...a.doc.querySelectorAll('#other-spaces-list button')].map(button => button.textContent), ["Add"]);
      } else if (fault === "headline") {
        assert.equal(a.node("connection-title").textContent, "This computer is starting");
      } else {
        assert.equal(a.node("agents-heading").textContent, "Running in visible spaces (3)", a.node("agents-unavailable").textContent!);
        assert.equal(a.node("agents-unavailable").hidden, true);
        assert.deepEqual([...a.doc.querySelectorAll(".agent-space")].map(el => el.textContent), ["· business", "· cotal_cloud", "· longbow"]);
      }
    } finally { a.dom.window.close(); }
  });
}

test("Ask again sends one fresh approval request and keeps the working space", async () => {
  const status = ownerHomeStatus();
  const row = status.account.spaces[1]!;
  const a = await app({ installed: true, appVersion: "0.197.1", homeStatus: status, serviceControl: request => {
    if (request.op !== "register-again") return undefined;
    row.machineService = "approval-pending";
    delete row.lastRefusal;
    return { outcome: "approval-required" };
  } });
  try {
    const space = () => a.doc.querySelector<HTMLElement>('[data-space="cotal_cloud"]')!;
    const button = [...space().querySelectorAll("button")].find(button => button.textContent === "Ask again")!;
    assert.equal(a.calls.filter(call => call.op === "register-again").length, 0);
    button.click(); await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(a.calls.filter(call => call.op === "register-again"))), [{ op: "register-again", space: "cotal_cloud" }]);
    assert.match(space().textContent!, /Connected\. Sharing computer status needs owner approval\./);
    assert.ok(space().querySelector(".dot.connected"));
    assert.deepEqual([...space().querySelectorAll("button")].map(button => button.textContent), ["Remove"]);
    assert.equal(a.node("connection-title").textContent, "This computer is starting");
  } finally { a.dom.window.close(); }
});

for (const [code, label] of [["not-signed-in", "Sign in"], ["local-state-error", "Repair"], ["unconfirmed", "Ask again"], ["unsupported-by-space", "Remove"], ["rate-limited", "Ask again"]]) {
  test(`approval request failure ${code} offers ${label}`, async () => {
    const a = await app({ installed: true, appVersion: "0.197.1", homeStatus: ownerHomeStatus(), serviceControl: request => request.op === "register-again" ? { outcome: code } : undefined });
    try {
      const buttons = () => [...a.doc.querySelectorAll<HTMLButtonElement>('[data-space="cotal_cloud"] button')];
      buttons().find(button => button.textContent === "Ask again")!.click(); await settle();
      assert.match(a.doc.querySelector('[data-space="cotal_cloud"]')!.textContent!, /The approval request could not be sent\./);
      assert.doesNotMatch(a.doc.querySelector('[data-space="cotal_cloud"]')!.textContent!, /agents in this space keep running/i);
      assert.deepEqual(buttons().map(button => button.textContent), label === "Remove" ? ["Remove"] : [label, "Remove"]);
      assert.equal(a.doc.querySelector('[data-space="cotal_cloud"] .space-word')?.textContent, "Needs you");
      if (label === "Repair" || label === "Sign in") {
        buttons()[0]!.click(); await settle();
        if (label === "Repair") assert.equal(a.calls.filter(call => call.op === "repair-plan").at(-1)?.space, "cotal_cloud");
        else assert.equal(a.calls.filter(call => call.op === "login").at(-1)?.idp, COTAL_CLOUD_IDP);
      }
    } finally { a.dom.window.close(); }
  });
}

test("a space whose agent host exited at start twice in a row says so on its row, and a Reconnecting row keeps only its Remove", async () => {
  const account = { mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: true, observed: "starting", machineService: "approval-pending", lastRefusal: "Manager is not answering" },
  ] };
  for (const [exitsInARow, text, buttons] of [
    [1, "Starting this space. Cotal keeps trying by itself.", ["Remove"]],
    [2, "This space's agent host keeps stopping while it starts. Cotal keeps trying by itself.", ["Remove"]],
  ] as const) {
    const a = await app({ installed: true, account }, [{ space: "team", state: "restarting", restarts: 4, hostingIntent: true, exitsInARow, lastExit: "Manager exited (code 1)" }]);
    try {
      const row = a.doc.querySelector('#connected-spaces [data-space="team"]');
      assert.ok(row);
      assert.equal(row.querySelector("small")?.textContent, text, `${exitsInARow} exits in a row`);
      assert.deepEqual([...row.querySelectorAll("button")].map(button => button.textContent), buttons);
      assert.doesNotMatch(row.textContent ?? "", /code 1|Manager|restarts/, "the service's own words stay off the row");
    } finally { a.dom.window.close(); }
  }
});

test("an unconfirmed agent host start explains the delay at two minutes, and an older row stays ordinary", async () => {
  const account = { mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: true, observed: "starting", lastRefusal: "Manager is not answering" },
  ] };
  const manager = { space: "team", state: "starting", restarts: 0, hostingIntent: true, unitUnconfirmedSince: Date.now(),
    reason: "The hosted Manager unit did not publish its process identity" };
  const older = { space: "team", state: "starting", restarts: 0, hostingIntent: true };
  const homeStatus = { state: "ready", version: "test", account, managers: [manager] as (typeof manager | typeof older)[] };
  const a = await app({ installed: true, account, homeStatus });
  const copy = () => a.doc.querySelector('[data-space="team"] small')?.textContent;
  try {
    const ordinary = "Starting this space. Cotal keeps trying by itself.";
    a.advance(manager.unitUnconfirmedSince + 119_999 - a.dom.window.Date.now()); await a.quietTick();
    assert.equal(copy(), ordinary);
    a.advance(1); await a.quietTick();
    assert.equal(copy(), "Cotal can't start this space's agent host yet. Cotal keeps trying by itself.");
    assert.doesNotMatch(a.doc.querySelector('[data-space="team"]')?.textContent ?? "", /publish|process identity/);
    homeStatus.managers = [older];
    await a.tick();
    assert.equal(copy(), ordinary);
  } finally { a.dom.window.close(); }
});

test("F–G: an access observation changes only its space row and the two action refusals", async () => {
  const reason = "space-access-unconfirmed";
  const rowText = "Cotal couldn't confirm this computer's access to this space. Your agents there keep running. Cotal keeps trying.";
  const actionText = "Cotal couldn't confirm this computer's access to this space, so it can't open or stop this agent from here. The agent keeps running.";
  const connectors = [{ agent: "codex", state: "available" }];
  for (const kind of ["refused", "timeout", "answering"] as const) {
    const account = { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [
      { space: "team", desired: true, observed: kind === "answering" ? "connected" : "starting",
        ...(kind === "answering" ? {} : { lastRefusal: kind === "refused" ? reason : "Manager is not answering" }) },
      { space: "other", desired: true, observed: "connected" },
    ] };
    const managers = [{ space: "team", instanceId: "team-instance", state: kind === "answering" ? "answering" : "starting", connectors, hostingIntent: true, restarts: 0,
      ...(kind === "refused" ? { accessObservation: reason, observedAt: "2020-01-01T00:00:00Z", reason: "private fixture exchange diagnostic" } : {}) },
      { space: "other", instanceId: "other-instance", state: "answering", connectors, hostingIntent: true, restarts: 0 }];
    const agents = [{ space: "team", state: "read", agents: [{ name: "writer", lifecycleUid: "fixture-seat", application: "codex", cwd: "/work", startedAt: "2026-12-01T00:00:00Z", state: "running" }] }];
    const a = await app({ installed: true, count: 2, homeStatus: { state: "ready", version: "test", account, managers, agents, agentTerminal: true },
      serviceControl: request => request.op === "agent-stop" || request.op === "agent-terminal" ? { error: kind === "refused"
        ? { code: "TARGET_UNAVAILABLE", native: { code: "SPACE_ACCESS_UNCONFIRMED" }, message: actionText }
        : { code: "TARGET_UNAVAILABLE", message: "The Manager for this local agent is not answering." } } : undefined });
    try {
      const team = a.doc.querySelector('#connected-spaces [data-space="team"]')!;
      const other = a.doc.querySelector('#connected-spaces [data-space="other"]')!;
      assert.match(other.textContent!, /Working/);
      assert.equal(a.node("sidebar-status-word").textContent, kind === "answering" ? "Working" : "Reconnecting");
      if (kind === "answering") continue;
      assert.equal(team.querySelector("small")?.textContent, kind === "refused" ? rowText : "Starting this space. Cotal keeps trying by itself.");
      assert.doesNotMatch(a.doc.body.textContent ?? "", /private fixture exchange diagnostic/);
      assert.deepEqual([...team.querySelectorAll("button")].map(button => button.textContent), ["Remove"]);
      await a.click("view-running");
      for (const op of ["agent-terminal", "agent-stop"]) {
        a.doc.querySelector<HTMLButtonElement>(`#running-agents [data-op="${op}"]`)!.click();
        await a.push();
        const text = a.node("running-message").textContent!;
        if (kind === "refused") assert.equal(text, actionText);
        else assert.match(text, /TARGET_UNAVAILABLE\s+The Manager for this local agent is not answering\./);
      }
    } finally { a.dom.window.close(); }
  }
});

/** The in-window question a row's Remove opens, read by its parts. */
function removeQuestion(a: Awaited<ReturnType<typeof app>>) {
  const region = () => a.doc.querySelector<HTMLElement>(".remove-confirmation");
  const part = (name: string) => region()?.querySelector<HTMLElement>(`[data-part="${name}"]`) ?? undefined;
  return {
    region, part,
    text: () => region() ? [part("title")?.textContent, region()!.querySelector("p")?.textContent, [...region()!.querySelectorAll("button")].map(button => button.textContent)] : undefined,
    space: () => region()?.closest<HTMLElement>("[data-space]")?.dataset.space,
    // Requests are built in the page's realm, whose prototype a strict deep comparison rejects. A copy in this realm keeps
    // every key, an undefined one included, so the count, the keys and the target are still compared exactly.
    disconnects: () => structuredClone(a.calls.filter(call => call.op === "service-disconnect")),
  };
}
const ASKED = (space: string) => [`Remove ${space} from this computer?`, "", ["Cancel", "Remove"]];
const pressEscape = (a: Awaited<ReturnType<typeof app>>, target: Element) => target.dispatchEvent(new a.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

test("Remove waits for the space's agent review before it can disconnect", async () => {
  let release!: (value: Record<string, unknown>) => void;
  const review = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  const a = await app({ installed: true, connected: true,
    serviceControl: r => r.op === "service-disconnect-review" ? review : undefined });
  const ask = removeQuestion(a);
  try {
    const rowRemove = a.doc.querySelector<HTMLButtonElement>('#connected-spaces [data-space="team"] button[data-action="remove"]')!;
    const progress = () => [...a.doc.querySelectorAll('[role="status"][data-action-progress]')];
    rowRemove.click();
    await settle();
    const confirm = ask.part("remove") as HTMLButtonElement;
    assert.equal(confirm.disabled, true, "Remove waits for the reviewed agent list");
    assert.equal(a.doc.activeElement, ask.part("cancel"));
    assert.deepEqual(progress().map(node => node.textContent), ["Checking which agents are running…"]);
    assert.equal(progress()[0]!.hasAttribute("data-progress-spinner"), false, "the pressed Remove shows the spinner");
    assert.equal(rowRemove.textContent, "Remove");
    assert.equal(rowRemove.getAttribute("aria-busy"), "true");
    assert.equal(rowRemove.hasAttribute("data-progress-control"), true);
    assert.equal(confirm.getAttribute("aria-describedby"), progress()[0]!.id);
    confirm.click();
    assert.equal(ask.disconnects().length, 0);
    release({ kind: "service-disconnect-review", space: "team", agents: [{ id: "uid_writer", name: "Writer", application: "codex" }] });
    await settle();
    assert.equal(confirm.disabled, false);
    assert.equal(progress().length, 0);
    assert.equal(rowRemove.hasAttribute("aria-busy"), false);
    assert.equal(confirm.hasAttribute("aria-describedby"), false);
    assert.match(ask.region()?.textContent ?? "", /This stops 1 running agent \(Writer/);
    confirm.click(); await settle();
    assert.deepEqual(structuredClone(ask.disconnects()), [{ op: "service-disconnect", space: "team", reviewed: { agents: ["uid_writer"] } }]);
  } finally { a.dom.window.close(); }
});

test("a failed Remove review ends its pending sentence and leaves Remove disabled", async () => {
  let release!: (value: Record<string, unknown>) => void;
  const review = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  const a = await app({ installed: true, connected: true,
    serviceControl: r => r.op === "service-disconnect-review" ? review : undefined });
  const ask = removeQuestion(a);
  const progress = () => [...a.doc.querySelectorAll('[role="status"][data-action-progress]')];
  try {
    const rowRemove = a.doc.querySelector<HTMLButtonElement>('#connected-spaces [data-space="team"] button[data-action="remove"]')!;
    rowRemove.click(); await settle();
    assert.deepEqual(progress().map(node => node.textContent), ["Checking which agents are running…"]);
    assert.equal(rowRemove.hasAttribute("data-progress-control"), true);
    release({ error: { code: "UNKNOWN_OP" } }); await settle();
    assert.equal(progress().length, 0);
    assert.equal(rowRemove.hasAttribute("data-progress-control"), false);
    assert.equal((ask.part("remove") as HTMLButtonElement).disabled, true);
    assert.equal(ask.disconnects().length, 0);
  } finally { a.dom.window.close(); }
});

for (const variant of ["unknown", "started", "ended", "now readable", "wrong space", "older", "late"] as const) test(`Remove handles a ${variant} review without sending an unreviewed disconnect`, async () => {
  const agents = [{ id: "uid_next", name: "Next writer", application: "codex" }];
  const first = { kind: "service-disconnect-review", space: variant === "wrong space" ? "other" : "team",
    agents: variant === "unknown" || variant === "now readable" ? null : variant === "ended" ? agents : [] };
  const next = { ...first, agents: variant === "ended" ? [] : agents };
  const changes = variant === "started" || variant === "ended" || variant === "now readable";
  let release!: (value: Record<string, unknown>) => void;
  const wait = new Promise<Record<string, unknown>>(resolve => { release = resolve; });
  let attempts = 0;
  const a = await app({ installed: true, connected: true, serviceControl: r => {
    if (r.op === "service-disconnect-review") {
      if (variant === "older") return { error: { code: "UNKNOWN_OP" } };
      if (variant === "late") return wait;
      return first;
    }
    if (r.op === "service-disconnect" && changes && ++attempts === 1) return { error: { code: "REVIEW_REQUIRED", review: next } };
  } });
  const ask = removeQuestion(a);
  try {
    a.doc.querySelector<HTMLButtonElement>('#connected-spaces [data-space="team"] button[data-action="remove"]')!.click(); await settle();
    if (variant === "late") {
      assert.equal(a.doc.querySelectorAll('[role="status"][data-action-progress]').length, 1);
      ask.part("cancel")!.click();
      assert.equal(a.doc.querySelectorAll('[role="status"][data-action-progress]').length, 0);
      release(next); await settle();
      assert.equal(a.doc.querySelectorAll('[role="status"][data-action-progress]').length, 0);
      assert.equal(ask.region(), null);
    } else if (variant === "wrong space") {
      assert.match(ask.region()?.textContent ?? "", /Cotal couldn't read which agents stop\. Nothing was stopped or removed\./);
      assert.equal((ask.part("remove") as HTMLButtonElement).disabled, true);
    } else if (variant === "older") {
      assert.match(ask.region()?.textContent ?? "", /Cotal can't show which agents stop until its background service restarts\. Restart it, then remove the space again\. Nothing was stopped or removed\./);
      assert.equal((ask.part("remove") as HTMLButtonElement).disabled, true);
    } else if (variant === "unknown") {
      assert.match(ask.region()?.textContent ?? "", /Cotal couldn't check which agents are running\. Any that are running from this space stop\./);
      ask.part("remove")!.click(); await settle();
      assert.deepEqual(ask.disconnects(), [{ op: "service-disconnect", space: "team", reviewed: { agents: null } }]);
    } else {
      ask.part("remove")!.click(); await settle();
      assert.match(ask.region()?.textContent ?? "", /The running agents changed\. Check the list again\./);
      assert.equal(ask.region()?.textContent?.includes("This stops 1 running agent (Next writer"), variant !== "ended");
      assert.equal(a.doc.activeElement, ask.part("title"));
      assert.equal(ask.disconnects().length, 1);
      ask.part("remove")!.click(); await settle();
      assert.deepEqual(ask.disconnects(), [first, next].map(review => ({ op: "service-disconnect", space: "team", reviewed: { agents: review.agents?.map(agent => agent.id) ?? null } })));
    }
    if (variant === "older" || variant === "late" || variant === "wrong space") assert.equal(ask.disconnects().length, 0);
  } finally { a.dom.window.close(); }
});

test("Remove on a Reconnecting row asks first, and removes nothing until the person agrees", async () => {
  const account = { mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: true, observed: "not-requested", lastRefusal: "Manager is not answering" },
  ] };
  for (const agree of [false, true]) {
    const a = await app({ installed: true, account }, [{ space: "team", state: "restarting", restarts: 1, hostingIntent: true, exitsInARow: 1 }]);
    const ask = removeQuestion(a);
    try {
      const row = a.doc.querySelector<HTMLElement>('#connected-spaces [data-space="team"]')!;
      assert.deepEqual([...row.querySelectorAll(".space-actions button")].map(button => button.textContent), ["Remove"]);
      row.querySelector<HTMLButtonElement>(".space-actions button")!.click(); await settle();
      assert.deepEqual(ask.text(), ASKED("My team"), "the person is asked first, in the window");
      assert.equal(ask.disconnects().length, 0, "the question alone removes nothing");
      ask.part(agree ? "remove" : "cancel")!.click(); await settle();
      assert.equal(ask.disconnects().length, agree ? 1 : 0, agree ? "agreeing removes the space" : "declining removes nothing");
    } finally { a.dom.window.close(); }
  }
});

test("every Remove asks the same question, and declining removes nothing", async () => {
  const spawnScope = { state: "refused", lastRefusal: "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status." };
  const cases: [string, Parameters<typeof app>[0], Record<string, unknown>[] | undefined, number][] = [
    ["a connected row with no fix", { installed: true, connected: true, count: 2 }, undefined, 0],
    ["the Remove beside a fix", { installed: true, account: { mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "refused", lastRefusal: spawnScope.lastRefusal }] } }, [{ ...spawnScope, space: "team" }], 1],
  ];
  for (const [name, options, managers, index] of cases) {
    for (const agree of [false, true]) {
      const a = await app(options, managers);
      const ask = removeQuestion(a);
      try {
        const row = a.doc.querySelector<HTMLElement>('#connected-spaces [data-space="team"]')!;
        const buttons = [...row.querySelectorAll<HTMLButtonElement>(".space-actions button")];
        assert.equal(buttons.findIndex(button => button.textContent === "Remove"), index, `${name}: the row has a Remove at ${index}`);
        buttons[index]!.click(); await settle();
        assert.deepEqual(ask.text(), ASKED("My team"), `${name}: the person is asked first`);
        ask.part(agree ? "remove" : "cancel")!.click(); await settle();
        assert.equal(ask.disconnects().length, agree ? 1 : 0, `${name}: ${agree ? "agreeing removes the space" : "declining removes nothing"}`);
      } finally { a.dom.window.close(); }
    }
  }
});

test("one press of Remove opens the question with Cancel focused and sends nothing, and the window never uses a script dialog", async () => {
  const a = await app({ installed: true, connected: true, count: 2 });
  const ask = removeQuestion(a);
  const dialogs: string[] = [];
  for (const name of ["confirm", "alert", "prompt"] as const) (a.dom.window as unknown as Record<string, (message: string) => unknown>)[name] = message => { dialogs.push(`${name}: ${message}`); return false; };
  try {
    const remove = a.doc.querySelector<HTMLButtonElement>('#connected-spaces [data-space="team"] .space-actions button')!;
    assert.equal(remove.getAttribute("aria-label"), "Remove My team");
    remove.click(); await settle();
    assert.deepEqual(ask.text(), ASKED("My team"));
    assert.equal(ask.space(), "team");
    assert.equal(ask.region()?.getAttribute("role"), "region");
    assert.equal(a.doc.activeElement, ask.part("cancel"), "Cancel has focus when the question opens");
    assert.equal(ask.disconnects().length, 0);
    assert.deepEqual(dialogs, []);
  } finally { a.dom.window.close(); }
});

test("Cancel and Escape close the question, send nothing, keep the row, and return focus to that row's Remove", async () => {
  for (const close of ["cancel", "escape"] as const) {
    const a = await app({ installed: true, connected: true, count: 2 });
    const ask = removeQuestion(a);
    try {
      const remove = () => a.doc.querySelector<HTMLButtonElement>('#connected-spaces [data-space="team"] .space-actions button')!;
      remove().click(); await settle();
      if (close === "cancel") ask.part("cancel")!.click(); else pressEscape(a, ask.part("cancel")!);
      await settle();
      assert.equal(ask.region(), null, `${close} closes the question`);
      assert.equal(ask.disconnects().length, 0, `${close} sends nothing`);
      assert.ok(a.doc.querySelector('#connected-spaces [data-space="team"]'), `${close} keeps the row`);
      assert.equal(a.doc.activeElement, remove(), `${close} returns focus to the row's Remove`);
    } finally { a.dom.window.close(); }
  }
});

test("Remove on the question sends one request for that space, shows its progress while it runs, and a second press sends nothing", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let disconnects = 0;
  const a = await app({ installed: true, connected: true, count: 2, serviceControl: request => {
    if (request.op !== "service-disconnect") return undefined;
    disconnects++;
    return undefined;
  } });
  const ask = removeQuestion(a);
  const invoke = (a.dom.window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: { request?: { op?: string } }) => Promise<unknown> } }).__TAURI_INTERNALS__;
  const original = invoke.invoke.bind(invoke);
  invoke.invoke = async (cmd, args) => { if (args?.request?.op === "service-disconnect") await held; return original(cmd, args); };
  try {
    a.doc.querySelector<HTMLButtonElement>('#connected-spaces [data-space="team"] .space-actions button')!.click(); await settle();
    const confirm = ask.part("remove")!;
    confirm.click(); confirm.click(); await settle();
    assert.equal(ask.region(), null, "the question closes when Remove is pressed");
    assert.match(a.doc.querySelector('[role="status"][data-action-progress]')?.textContent ?? "", /^Removing My team from this computer…$/, "the progress shows while the request runs");
    const rowRemove = a.doc.querySelector<HTMLButtonElement>('#connected-spaces [data-space="team"] button[aria-label="Remove My team"]');
    assert.ok(rowRemove, "the row keeps its Remove while the request runs");
    assert.deepEqual([rowRemove.disabled, rowRemove.getAttribute("aria-busy"), rowRemove.hasAttribute("data-progress-control")], [true, "true", true],
      "the progress is on the row's own Remove, which is disabled while the request runs");
    rowRemove.click(); await settle();
    assert.equal(ask.region(), null, "the busy row's Remove opens nothing");
    release(); await settle();
    assert.deepEqual(ask.disconnects(), [{ op: "service-disconnect", space: "team", reviewed: { agents: [] } }], "exactly one request, for exactly that space");
    assert.equal(disconnects, 1);
    assert.equal(a.doc.querySelector('#connected-spaces [data-space="team"]'), null, "the verified result shows the row gone");
  } finally { a.dom.window.close(); }
});

test("a status push while the question is open keeps it on the same space, or closes it with nothing sent when that space can no longer be removed", async () => {
  const two = (spaces: Record<string, unknown>[]) => ({ mode: "account", hostSupport: "supported", spaces });
  const row = (space: string, extra: Record<string, unknown> = {}) => ({ space, desired: true, observed: "not-requested", lastRefusal: "Manager is not answering", ...extra });
  const manager = (space: string) => ({ space, state: "restarting", restarts: 1, hostingIntent: true, exitsInARow: 1 });
  for (const change of ["still-removable", "still-removable-title-change", "gone", "not-removable"] as const) {
    const options: Parameters<typeof app>[0] = { installed: true, account: two([row("team"), row("other")]) };
    const managers = [manager("team"), manager("other")];
    const a = await app(options, managers);
    const ask = removeQuestion(a);
    try {
      a.doc.querySelector<HTMLButtonElement>('#connected-spaces [data-space="team"] .space-actions button')!.click(); await settle();
      const before = a.doc.querySelector('#connected-spaces [data-space="team"]');
      ask.part("remove")!.focus();
      // Reordering repaints every row and leaves the card's title as it was. The title-change arm is the case that failed at
      // the first fix head: the space's new state also changes the card's title, which moved focus off the question.
      if (change === "still-removable") options.account = two([row("other"), row("team")]);
      if (change === "still-removable-title-change") options.account = two([row("other"), row("team", { lastRefusal: "unreachable", observed: "unreachable" })]);
      if (change === "gone") { options.account = two([row("other")]); managers.splice(0, 1); }
      if (change === "not-removable") options.account = two([row("team", { removal: { state: "running" } }), row("other")]);
      const title = a.node("connection-title").textContent;
      await a.push();
      assert.notEqual(a.doc.querySelector('#connected-spaces [data-space="team"]'), before, `${change}: the push replaced the rows`);
      if (change === "still-removable") assert.equal(a.node("connection-title").textContent, title, "the push left the card title as it was");
      if (change === "still-removable-title-change") assert.notEqual(a.node("connection-title").textContent, title, "the push changed the card title");
      if (change.startsWith("still-removable")) {
        assert.deepEqual(ask.text(), ASKED("My team"), `${change}: the question stays open`);
        assert.equal(ask.space(), "team", `${change}: on the same space, not on the row now in its place`);
        assert.equal(a.doc.activeElement, ask.part("remove"), `${change}: with the same focus`);
        ask.part("remove")!.click(); await settle();
        assert.deepEqual(ask.disconnects(), [{ op: "service-disconnect", space: "team", reviewed: { agents: [] } }]);
      } else {
        assert.equal(ask.region(), null, `${change}: the question closes`);
        assert.equal(ask.disconnects().length, 0, `${change}: nothing is sent`);
      }
    } finally { a.dom.window.close(); }
  }
});

test("a status push that changes the card's title keeps focus on the open question, so Escape still cancels it, and leaves focus the person moved elsewhere", async () => {
  const account = (team: Record<string, unknown>) => ({ mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: true, observed: "not-requested", lastRefusal: "Manager is not answering", ...team },
    { space: "other", desired: true, observed: "not-requested", lastRefusal: "Manager is not answering" },
  ] });
  const managers = [{ space: "team", state: "restarting", restarts: 1, hostingIntent: true, exitsInARow: 1 }, { space: "other", state: "restarting", restarts: 1, hostingIntent: true, exitsInARow: 1 }];
  for (const focus of ["question", "outside"] as const) {
    const options: Parameters<typeof app>[0] = { installed: true, account: account({}) };
    const a = await app(options, managers);
    const ask = removeQuestion(a);
    const rowRemove = (space: string) => a.doc.querySelector<HTMLButtonElement>(`#connected-spaces [data-space="${space}"] .space-actions button`)!;
    try {
      rowRemove("team").click(); await settle();
      const outside = rowRemove("other");
      if (focus === "outside") outside.focus();
      options.account = account({ lastRefusal: "unreachable", observed: "unreachable" });
      await a.push();
      assert.equal(a.node("announcer").textContent, a.node("connection-title").textContent, `${focus}: the card's title is still announced`);
      assert.equal(ask.space(), "team", `${focus}: the question stays open on its space`);
      if (focus === "outside") {
        // The control: with focus outside the question, the card's own rule moves it to the title, so this push does change the card.
        assert.equal(a.doc.activeElement, a.node("connection-title"), "focus outside the question follows the card's title");
        assert.notEqual(ask.region()?.contains(a.doc.activeElement), true, "focus the person moved away is not pulled back into the question");
        assert.equal(ask.disconnects().length, 0);
        continue;
      }
      assert.equal(a.doc.activeElement, ask.part("cancel"), "the question keeps focus through the title change");
      pressEscape(a, a.doc.activeElement!); await settle();
      assert.equal(ask.region(), null, "Escape closes the question");
      assert.deepEqual(ask.disconnects(), [], "Escape sends nothing");
      assert.equal(a.doc.activeElement, rowRemove("team"), "focus returns to that row's Remove");
    } finally { a.dom.window.close(); }
  }
});

test("a space whose machine service is still registering does not ask the space owner for anything on its row", async () => {
  const account = { mode: "account", hostSupport: "supported", spaces: [
    { space: "team", desired: true, observed: "starting", machineService: "registering" },
    { space: "wait", desired: true, observed: "starting", machineService: "approval-pending" },
  ] };
  const a = await app({ installed: true, account }, [{ space: "team", state: "restarting", restarts: 1, hostingIntent: true, exitsInARow: 0 }, { space: "wait", state: "restarting", restarts: 1, hostingIntent: true, exitsInARow: 0 }]);
  try {
    const registering = a.doc.querySelector('#connected-spaces [data-space="team"]');
    const waiting = a.doc.querySelector('#connected-spaces [data-space="wait"]');
    assert.ok(registering && waiting);
    assert.doesNotMatch(registering.textContent ?? "", /approv|space owner/i);
    assert.match(registering.textContent ?? "", /Starting/);
    assert.match(waiting.textContent ?? "", /Waiting for the space owner to approve this computer\./);
  } finally { a.dom.window.close(); }
});

test("the agent list says a starting space shows its agents once it has started and counts what was read so far", async () => {
  const account = { mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "starting" }, { space: "slow", desired: true, observed: "starting" }] };
  const agents = [{ space: "team", state: "read", agents: [{ name: "writer", application: "codex", cwd: "/work", startedAt: "2026-12-01T00:00:00Z", state: "running" }] }, { space: "slow", state: "unreadable", starting: true }];
  const a = await app({ installed: true, appVersion: "0.197.1", homeStatus: { state: "ready", version: "0.197.1", managers: [{ space: "slow", state: "restarting", restarts: 4, hostingIntent: true, exitsInARow: 3 }], account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", ...account }, agents } });
  try {
    assert.equal(a.node("agents-heading").textContent, "Running in visible spaces (1 so far)");
    assert.equal(a.node("agents-unavailable").textContent, "Agents in slow show here once it has started.");
  } finally { a.dom.window.close(); }
});

// The Restart or Remove question asked again after its list changed, and what Cancel and a later question then show and send.
// The service answers a confirmed request with needs-confirm and a changed list, the person cancels, asks again and confirms. Every request is recorded, and the ids sent
// must be the ids of the list the person was shown. Each ordinary case changes the list one way; the controls leave it as it was.
const agentRow = (id: string, label = id, kind: "agent" | "host" = "agent") => ({ id, label, kind });
const FIRST = agentRow("agent:team:one", "one in My team");
const SECOND = agentRow("agent:team:two", "two in My team");
const HOST_ROW = agentRow("host:team", "My team's agent host", "host");

type Change = { name: string; before: ReturnType<typeof agentRow>[]; after: ReturnType<typeof agentRow>[] };
const CHANGES: Change[] = [
  { name: "none becomes one agent", before: [], after: [FIRST] },
  { name: "one agent becomes none", before: [FIRST], after: [] },
  { name: "an agent becomes another with another label and id", before: [FIRST], after: [SECOND] },
  { name: "an agent is replaced under the same label with a new id", before: [FIRST], after: [agentRow("agent:team:one-replacement", FIRST.label)] },
  { name: "a host becomes an agent", before: [HOST_ROW], after: [FIRST] },
];
const idsOf = (rows: readonly { id: string }[]): string[] => rows.map(row => row.id);

/** A running service whose first confirmed request for `op` answers needs-confirm with `after`; later confirmed requests are refused, so that only a deliberate confirmation of what was shown is recorded. */
function changingService(op: "restart" | "remove-service", before: readonly ReturnType<typeof agentRow>[], after: readonly ReturnType<typeof agentRow>[]) {
  let answeredChanged = false;
  let listed = before;
  return (r: Request): Record<string, unknown> | undefined => {
    if (r.op === "service") return { ...runningService, agents: listed.map(row => row.label), lines: listed };
    if (r.op !== op) return undefined;
    if (r.confirm !== true) return { state: "needs-confirm", agents: listed.map(row => row.label), lines: listed };
    if (!answeredChanged) { answeredChanged = true; listed = after; return { state: "needs-confirm", agents: after.map(row => row.label), lines: after }; }
    return { state: op === "restart" ? "restarted" : "kept" };
  };
}
/** A running service whose list never changes. A confirmed request is answered with a final state, so the only thing the cell reads is which ids that request carried. */
function steadyService(op: "restart" | "remove-service", rows: readonly ReturnType<typeof agentRow>[]) {
  return (r: Request): Record<string, unknown> | undefined => {
    if (r.op === "service") return { ...runningService, agents: rows.map(row => row.label), lines: rows };
    if (r.op !== op) return undefined;
    if (r.confirm !== true) return { state: "needs-confirm", agents: rows.map(row => row.label), lines: rows };
    return { state: op === "restart" ? "restarted" : "kept" };
  };
}
const confirmed = (a: { calls: Request[] }, op: string): string[][] => JSON.parse(JSON.stringify(a.calls.filter(r => r.op === op && r.confirm === true).map(r => r.agents)));
const reviewLabels = (a: { node: (id: string) => HTMLElement }): string[] => [...a.node("service-manage-agents").querySelectorAll("li")].map(li => li.textContent ?? "");

for (const op of ["restart", "remove-service"] as const) {
  const open = op === "restart" ? "restart-service" : "remove-service";
  for (const change of CHANGES) {
    test(`${op}: ${change.name}, the changed question is cancelled and asked again, and the ids sent are the ids shown`, async () => {
      const a = await app({ installed: true, connected: true, serviceControl: changingService(op, change.before, change.after) });
      try {
        await a.click("view-settings");
        await a.click(open);
        await a.click("service-manage-confirm");
        assert.deepEqual(reviewLabels(a), change.after.map(row => row.label), "the changed question shows the changed list");
        const calls = a.calls.length;
        await a.click("service-manage-cancel");
        assert.equal(a.calls.slice(calls).filter(r => r.op === op).length, 0, "Cancel sends no operation");
        assert.equal(a.doc.activeElement?.id, open, "Cancel returns focus to the button that asked");
        assert.equal(a.node("service-agent-names").textContent, change.after.map(row => row.label).join(""), "Settings behind the question lists the changed agents, not the earlier ones");
        await a.click(open);
        assert.deepEqual(reviewLabels(a), change.after.map(row => row.label), "the question asked again shows the changed list");
        await a.click("service-manage-confirm");
        assert.deepEqual(confirmed(a, op), [idsOf(change.before), idsOf(change.after)], "the first confirmation sent the ids it showed, and the one after the changed question sent the ids of the changed list");
      } finally { a.dom.window.close(); }
    });
  }

  test(`${op}: an unchanged list, cancelled before any confirmation and asked again, sends the same id once`, async () => {
    const a = await app({ installed: true, connected: true, serviceControl: steadyService(op, [FIRST]) });
    try {
      await a.click("view-settings");
      await a.click(open);
      const calls = a.calls.length;
      await a.click("service-manage-cancel");
      assert.equal(a.calls.slice(calls).filter(r => r.op === op).length, 0, "Cancel of the first question sends no operation");
      assert.equal(a.doc.activeElement?.id, open, "Cancel returns focus to the button that asked");
      assert.equal(a.node("service-agent-names").textContent, FIRST.label, "Settings behind the question lists the same agent");
      await a.click(open);
      assert.deepEqual(reviewLabels(a), [FIRST.label]);
      await a.click("service-manage-confirm");
      assert.deepEqual(confirmed(a, op), [idsOf([FIRST])], "one confirmation, with the unchanged id");
    } finally { a.dom.window.close(); }
  });
}

test("restart: a list that grows from none to one asks again with the history warning, not the none-running sentence", async () => {
  const a = await app({ installed: true, connected: true, serviceControl: changingService("restart", [], [FIRST]) });
  try {
    await a.click("view-settings");
    await a.click("restart-service");
    await a.click("service-manage-confirm");
    await a.click("service-manage-cancel");
    await a.click("restart-service");
    const panel = visibleText(a.node("service-manage-confirmation"));
    assert.ok(!panel.includes(NONE), "an agent is running, so the question does not say none are");
    assert.ok(panel.includes("Some agents may lose their conversation history."), "the history warning is shown");
    assert.ok((a.node("service-manage-title").getAttribute("aria-describedby") ?? "").split(/\s+/).includes("service-manage-copy"), "the warning is the heading's description");
  } finally { a.dom.window.close(); }
});

test("restart: a list that shrinks to none, cancelled and asked again, says none are running and sends no id", async () => {
  const a = await app({ installed: true, connected: true, serviceControl: changingService("restart", [FIRST], []) });
  try {
    await a.click("view-settings");
    await a.click("restart-service");
    await a.click("service-manage-confirm");
    await a.click("service-manage-cancel");
    assert.equal(visibleText(a.node("service-manage-row")).includes(NONE), true, "Settings behind the question says none are running");
    await a.click("restart-service");
    assert.equal(occurrences(visibleText(a.node("service-manage-confirmation")), NONE), 1);
    await a.click("service-manage-confirm");
    assert.deepEqual(confirmed(a, "restart"), [idsOf([FIRST]), []], "the first confirmation sent the agent it showed, and the one after the question that shows none sends no id");
  } finally { a.dom.window.close(); }
});

// The order a service read and a confirmed request answer in, around Cancel. The fixture holds replies by hand and tags each service read with its own version, so the cell can say which read
// the Settings text came from. `service-manage.ts` serialises reads: `load` returns at once while one is outstanding (:283), and a status change that arrives meanwhile queues one more read
// through `reloadInventory` (:370, run at :295). So a newer read C never overtakes an older A; C starts when A returns. B below is the changed question a confirmed request answers.
interface Hold<T> { readonly promise: Promise<T>; release(value: T): void }
const hold = <T,>(): Hold<T> => { let release!: (value: T) => void; const promise = new Promise<T>(resolve => { release = resolve; }); return { promise, release }; };
const versioned = (rows: readonly ReturnType<typeof agentRow>[], version: string): Record<string, unknown> => ({ ...runningService, version, agents: rows.map(row => row.label), lines: rows });
/** The status a push carries: its managers row differs per `tag`, which is what the portrait's inventory snapshot reads, so a push with a new tag asks for a fresh service read. */
const inventoryStatus = (tag: string): Record<string, unknown> => ({
  state: "ready", version: "test",
  managers: [{ space: tag, state: "starting", reason: "a read for the order cells", observedAt: new Date(0).toISOString() }],
  account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] },
});
const portraitText = (a: { node: (id: string) => HTMLElement }): string => `${a.node("service-portrait").textContent} ${a.node("service-agent-names").textContent}`;

for (const op of ["restart", "remove-service"] as const) {
  const open = op === "restart" ? "restart-service" : "remove-service";
  // The service answers the first read with the earlier list, the held read A with a list tagged v2, and the confirmed request with a needs-confirm that carries the changed list B.
  // `holdA` holds read A; `holdB` holds the confirmed request's reply.
  // `counts` is the test's own counter of service reads started, so a cell can say that a read really started before a press; it is not read from the product.
  // `holdC` holds the third read; `reask` is the list the service asks about when the changed question B is confirmed (the daemon re-asking C).
  const scenario = (options: { holdA?: Hold<Record<string, unknown>>; holdB?: Hold<Record<string, unknown>>; holdC?: Hold<Record<string, unknown>>; newer?: Record<string, unknown>; reask?: readonly ReturnType<typeof agentRow>[]; counts?: { reads: number } }) => {
    const before = [FIRST], changed = [SECOND];
    let readNumber = 0, confirmations = 0;
    return (r: Request): Record<string, unknown> | Promise<Record<string, unknown> | undefined> | undefined => {
      if (r.op === "service") {
        readNumber++;
        if (options.counts) options.counts.reads = readNumber;
        if (readNumber === 1) return versioned(before, "0.192.1");
        if (readNumber === 2 && options.holdA) return options.holdA.promise;
        if (readNumber === 3 && options.holdC) return options.holdC.promise;
        return options.newer ?? versioned(before, `0.192.${readNumber}`);
      }
      if (r.op !== op) return undefined;
      if (r.confirm !== true) return { state: "needs-confirm", agents: before.map(row => row.label), lines: before };
      confirmations++;
      if (confirmations >= 2 && options.reask) return needs(options.reask);
      return options.holdB ? options.holdB.promise : { state: "needs-confirm", agents: changed.map(row => row.label), lines: changed };
    };
  };
  const needs = (rows: readonly ReturnType<typeof agentRow>[]): Record<string, unknown> => ({ state: "needs-confirm", agents: rows.map(row => row.label), lines: rows });

  // RED at main: read A is started before the changed question and answers after Cancel with the earlier list. The question showed the changed list; Cancel must not bring A's older list back.
  test(`${op}: a service read started before the changed question and answered after Cancel does not restore the older list`, async () => {
    const holdA = hold<Record<string, unknown>>();
    const a = await app({ installed: true, connected: true, serviceControl: scenario({ holdA }), homeStatus: inventoryStatus("one") });
    try {
      await a.click("view-settings");
      a.options.homeStatus = inventoryStatus("two");
      await a.push();
      await a.click(open);
      await a.click("service-manage-confirm");
      assert.deepEqual(reviewLabels(a), [SECOND.label], "the changed question shows the changed list");
      await a.click("service-manage-cancel");
      assert.ok(portraitText(a).includes(SECOND.label) && !portraitText(a).includes(FIRST.label), "straight after Cancel, before A answers, Settings lists the changed agents");
      holdA.release(versioned([FIRST], "0.192.9"));
      await settle();
      assert.ok(portraitText(a).includes(SECOND.label) && !portraitText(a).includes(FIRST.label), "after the older read A answers, Settings keeps the changed agents");
    } finally { a.dom.window.close(); }
  });

  // RED at main for the same reason, answered BEFORE Cancel while the changed question is open: the open question must keep B, and Cancel must then show B's list, not A's.
  test(`${op}: a service read started before the changed question and answered while it is open leaves the question on its list, and Cancel shows the changed list`, async () => {
    const holdA = hold<Record<string, unknown>>();
    const a = await app({ installed: true, connected: true, serviceControl: scenario({ holdA }), homeStatus: inventoryStatus("one") });
    try {
      await a.click("view-settings");
      a.options.homeStatus = inventoryStatus("two");
      await a.push();
      await a.click(open);
      await a.click("service-manage-confirm");
      holdA.release(versioned([FIRST], "0.192.9"));
      await settle();
      assert.deepEqual(reviewLabels(a), [SECOND.label], "the open question keeps the changed list when an older read answers");
      await a.click("service-manage-cancel");
      assert.ok(portraitText(a).includes(SECOND.label) && !portraitText(a).includes(FIRST.label), "Cancel shows the changed list and not the older read's");
    } finally { a.dom.window.close(); }
  });

  // GUARD: a read C that starts after A returned reads a newer list, and it wins; the question open meanwhile is not changed under the person.
  test(`${op}: a newer read answered while the changed question is open does not change the question, and shows after Cancel`, async () => {
    const a = await app({ installed: true, connected: true, serviceControl: scenario({ newer: versioned([agentRow("agent:team:three", "three in My team")], "0.192.7") }), homeStatus: inventoryStatus("one") });
    try {
      await a.click("view-settings");
      await a.click(open);
      await a.click("service-manage-confirm");
      a.options.homeStatus = inventoryStatus("two");
      await a.push();
      assert.deepEqual(reviewLabels(a), [SECOND.label], "the newer read does not change the open question's names");
      await a.click("service-manage-cancel");
      assert.ok(portraitText(a).includes("three in My team"), "after Cancel, Settings shows the newer read's list");
    } finally { a.dom.window.close(); }
  });

  // GUARD: the same newer read, answered after Cancel. Cancel showed the changed list; the newer read then replaces it, which is the newest list and so correct.
  test(`${op}: a newer read answered after Cancel shows its own list`, async () => {
    const a = await app({ installed: true, connected: true, serviceControl: scenario({ newer: versioned([agentRow("agent:team:three", "three in My team")], "0.192.7") }), homeStatus: inventoryStatus("one") });
    try {
      await a.click("view-settings");
      await a.click(open);
      await a.click("service-manage-confirm");
      await a.click("service-manage-cancel");
      a.options.homeStatus = inventoryStatus("two");
      await a.push();
      assert.ok(portraitText(a).includes("three in My team"), "the newer read's list is shown once it answers");
      await a.click(open);
      assert.deepEqual(reviewLabels(a), ["three in My team"], "the question asked again is about the newer list");
    } finally { a.dom.window.close(); }
  });

  // CONTROL (predicted GREEN at main): the changed question B is open and a host-only read C is accepted meanwhile; confirming B WITHOUT Cancel sends B's ids and no others, never C's, and the service
  // then asks about C, which carries no history warning. What would make it fail: a product that lets an accepted read replace the open question's names, its copy and description, or its ids;
  // each of those assertions reads the open question before the press, and the sequence assertion reads what was sent.
  test(`${op}: confirming the changed question while a host-only read was accepted sends only the changed ids, and the service asks about the host`, async () => {
    const counts = { reads: 0 };
    const a = await app({ installed: true, connected: true, serviceControl: scenario({ counts, newer: versioned([HOST_ROW], "0.192.7"), reask: [HOST_ROW] }), homeStatus: inventoryStatus("one") });
    try {
      await a.click("view-settings");
      await a.click(open);
      await a.click("service-manage-confirm");
      const copyOfB = a.node("service-manage-copy").textContent;
      const describedOfB = a.node("service-manage-title").getAttribute("aria-describedby");
      assert.deepEqual(reviewLabels(a), [SECOND.label], "the changed question is open");
      const readsBefore = counts.reads;
      a.options.homeStatus = inventoryStatus("two");
      await a.push();
      assert.equal(counts.reads, readsBefore + 1, "the host-only read started while the question was open");
      assert.match(a.node("service-portrait").textContent ?? "", /version 0\.192\.7/, "the host-only read was accepted");
      assert.deepEqual(reviewLabels(a), [SECOND.label], "the open question keeps the changed names");
      assert.equal(a.node("service-manage-copy").textContent, copyOfB, "the open question keeps its copy");
      assert.equal(a.node("service-manage-title").getAttribute("aria-describedby"), describedOfB, "the open question keeps its description");
      const callsBefore = a.calls.length;
      await a.click("service-manage-confirm");
      assert.deepEqual(confirmed(a, op), [idsOf([FIRST]), idsOf([SECOND])], "the requests are the earlier ids and then the changed ids alone, never the host's");
      assert.equal(a.calls.slice(callsBefore).filter(r => r.op === op && r.confirm === true).length, 1, "one request for the press");
      assert.deepEqual(reviewLabels(a), [HOST_ROW.label], "the service then asks about the host");
      assert.ok(!(a.node("service-manage-title").getAttribute("aria-describedby") ?? "").split(/\s+/).includes("service-manage-copy"), "a host-only question carries no history warning");
    } finally { a.dom.window.close(); }
  });

  // RED at main: the host-only read C starts while the changed question B is open and is HELD across Cancel. Cancel sends no operation and returns focus, and straight after it, while C is held,
  // Settings must list B's changed agents; at main Cancel repaints the portrait from the older read A. Then C answers: its summary shows, and reopening asks about C.
  test(`${op}: a read held across Cancel leaves Settings on the changed list until it answers, then shows it and is asked about`, async () => {
    const holdA = hold<Record<string, unknown>>();
    const holdC = hold<Record<string, unknown>>();
    const counts = { reads: 0 };
    const a = await app({ installed: true, connected: true, serviceControl: scenario({ counts, holdA, holdC }), homeStatus: inventoryStatus("one") });
    try {
      await a.click("view-settings");
      a.options.homeStatus = inventoryStatus("two");
      await a.push();
      assert.equal(counts.reads, 2, "read A started before the question was confirmed");
      await a.click(open);
      await a.click("service-manage-confirm");
      assert.deepEqual(reviewLabels(a), [SECOND.label], "the changed question is open");
      holdA.release(versioned([FIRST], "0.192.5"));
      await settle();
      a.options.homeStatus = inventoryStatus("three");
      await a.push();
      assert.equal(counts.reads, 3, "read C started while the changed question was open");
      const callsBefore = a.calls.length;
      await a.click("service-manage-cancel");
      assert.equal(a.calls.slice(callsBefore).filter(r => r.op === op).length, 0, "Cancel sends no operation");
      assert.equal(a.doc.activeElement?.id, open, "Cancel returns focus to the button that asked");
      assert.ok(portraitText(a).includes(SECOND.label) && !portraitText(a).includes(FIRST.label), "while C is held, Settings lists the changed agents");
      holdC.release(versioned([HOST_ROW], "0.192.7"));
      await settle();
      assert.match(a.node("service-portrait").textContent ?? "", /version 0\.192\.7/, "C's summary is shown once it answers");
      await a.click(open);
      assert.deepEqual(reviewLabels(a), [HOST_ROW.label], "reopening asks about C");
    } finally { a.dom.window.close(); }
  });

  // The full read A, answered around the changed question B, carries what only a full read carries: the recovery state (busy, identity unknown, absent, unreadable service, unreadable agents, an
  // installation this app does not own or cannot name) and the held note of a stopped service. B carries managed lines and nothing else, so what A says about those must survive B. The
  // two stopped cells (withB) are RED at main: B's managed agent must be listed beside the held note, and at main the portrait is the older empty list A gave. The rest are GREEN at main, where the portrait is whatever the last accepted read gave. What would make one fail: a product that drops or ignores a full reply when B has refreshed
  // the portrait (the recovery button, the sentence or the held note goes missing), or that takes B's agents into a portrait that is not owned, known and readable (B's name then shows).
  const recoveryCases: { name: string; reply: Record<string, unknown>; says: readonly string[]; action: string; notB: boolean; withB?: boolean }[] = [
    { name: "a stopped service holding one agent", reply: { ...stoppedPortraitReply, version: "0.192.9", heldAgents: known(1) }, says: [heldSentence(1)], action: "", notB: false, withB: true },
    { name: "a stopped service holding an unchecked number", reply: { ...stoppedPortraitReply, version: "0.192.9", heldAgents: { state: "unknown" } }, says: [UNCHECKED_OTHER], action: "", notB: false, withB: true },
    { name: "unreadable agents", reply: { ...runningService, version: "0.192.9", agents: null, lines: null }, says: [UNREADABLE], action: "Check again", notB: true },
    { name: "an installation this app does not own", reply: { ...runningService, version: "0.192.9", own: false, agents: [FIRST.label], lines: [FIRST] }, says: ["This app can't restart or remove it."], action: "Repair", notB: true },
    { name: "an installation of unknown kind", reply: { ...runningService, version: "0.192.9", kind: null, agents: [FIRST.label], lines: [FIRST] }, says: ["This app can't restart or remove it."], action: "Repair", notB: true },
    { name: "a service that is absent", reply: { availability: "absent" }, says: ["No background service is set up."], action: "Set up again", notB: true },
    { name: "a service that could not be read", reply: { ...runningService, version: "0.192.9", availability: "unknown", agents: null, lines: null }, says: ["The background service could not be read."], action: "Repair", notB: true },
    { name: "an installation whose identity is unknown", reply: { availability: "running", identityKnown: false }, says: ["We couldn't tell what set it up."], action: "Repair", notB: true },
    { name: "a service that is busy", reply: { availability: "running", identityKnown: false, busy: true }, says: ["The background service is busy."], action: "Check again", notB: true },
  ];
  for (const state of recoveryCases) {
    test(`${op}: ${state.name}, said by a read answered after the changed question, is kept after Cancel`, async () => {
      const holdA = hold<Record<string, unknown>>();
      const a = await app({ installed: true, connected: true, serviceControl: scenario({ holdA }), homeStatus: inventoryStatus("one") });
      try {
        await a.click("view-settings");
        a.options.homeStatus = inventoryStatus("two");
        await a.push();
        await a.click(open);
        await a.click("service-manage-confirm");
        assert.deepEqual(reviewLabels(a), [SECOND.label], "the changed question is open");
        holdA.release(state.reply);
        await settle();
        assert.deepEqual(reviewLabels(a), [SECOND.label], "the changed question remains open after the full read answers");
        assert.equal(a.node("service-manage-confirmation").hidden, false, "the changed question is shown, not only filled in");
        assert.equal(a.node("service-manage-cancel").closest("[hidden]"), null, "Cancel is offered before it is pressed");
        await a.click("service-manage-cancel");
        const row = visibleText(a.node("service-manage-row"));
        for (const sentence of state.says) assert.equal(occurrences(row, sentence), 1, `Settings says ${JSON.stringify(sentence)} once`);
        assert.equal(a.node<HTMLButtonElement>("service-manage-action").hidden, state.action === "", state.action ? "the recovery button is offered" : "no recovery button is offered");
        if (state.action) assert.equal(a.node("service-manage-action").textContent, state.action, "the recovery button is the one the full read asked for");
        if (state.withB) assert.ok(row.includes(SECOND.label), "the changed agents are listed in a stopped service that holds agents");
        if (state.notB) assert.ok(!row.includes(SECOND.label), "the changed agents are not taken into a portrait that is not owned, known and readable");
      } finally { a.dom.window.close(); }
    });
  }

  // The middle order: read A started, confirm pressed, A answered between the press and B, then B released, Cancel, reopen. The reopened question must ask about B's list and send B's ids.
  test(`${op}: a read answered between the confirm press and the changed question does not bring the older ids back`, async () => {
    const holdA = hold<Record<string, unknown>>();
    const holdB = hold<Record<string, unknown>>();
    const a = await app({ installed: true, connected: true, serviceControl: scenario({ holdA, holdB }), homeStatus: inventoryStatus("one") });
    try {
      await a.click("view-settings");
      a.options.homeStatus = inventoryStatus("two");
      await a.push();
      await a.click(open);
      a.node<HTMLButtonElement>("service-manage-confirm").click();
      await settle();
      holdA.release(versioned([FIRST], "0.192.8"));
      await settle();
      assert.match(a.node("service-portrait").textContent ?? "", /version 0\.192\.8/, "A's reply is accepted, shown by its own version, while B is held");
      holdB.release(needs([SECOND]));
      await settle();
      assert.deepEqual(reviewLabels(a), [SECOND.label], "the changed question shows the changed list");
      await a.click("service-manage-cancel");
      await a.click(open);
      assert.deepEqual(reviewLabels(a), [SECOND.label], "the reopened question asks about the changed list, not A's");
      await a.click("service-manage-confirm");
      assert.deepEqual(confirmed(a, op).at(-1), idsOf([SECOND]), "the ids sent are the ids of the list shown");
    } finally { a.dom.window.close(); }
  });
}

// After a Restart that succeeds, what Settings holds about the service is the answer from before the Restart. Until a read that started after the success answers, Settings says it is checking and
// offers no new Restart, Remove or Stop. A read that started before the success cannot be that answer, also when Settings is closed and opened again, and a read is not started while Settings is closed.
// An ordinary background read, with no Restart, changes nothing. `counts` is the test's own counter of service reads started, not a product value.
const CHECKING = "Checking the background service\u2026";
const restartService = (options: { holdOlder?: Hold<Record<string, unknown>>; holdAfter?: Hold<Record<string, unknown>>; counts: { reads: number }; firstRows?: readonly ReturnType<typeof agentRow>[]; laterRows?: readonly ReturnType<typeof agentRow>[] }) => {
  let reads = 0;
  const after = options.holdOlder ? 3 : 2;
  return (r: Request): Record<string, unknown> | Promise<Record<string, unknown> | undefined> | undefined => {
    if (r.op === "service") {
      reads++;
      options.counts.reads = reads;
      if (reads === 1) return versioned(options.firstRows ?? [FIRST], "0.192.1");
      if (reads === 2 && options.holdOlder) return options.holdOlder.promise;
      if (reads === after && options.holdAfter) return options.holdAfter.promise;
      return versioned(options.laterRows ?? [FIRST], `0.193.${reads}`);
    }
    if (r.op !== "restart") return undefined;
    return r.confirm === true ? { state: "restarted" } : { state: "needs-confirm", agents: [FIRST.label], lines: [FIRST] };
  };
};
/** A service reply the app cannot read: its availability is none of the four it knows, so the read ends in the Repair outcome the app already shows for a read that fails. */
const UNREADABLE_REPLY = { availability: "unsupported" };
const READ_FAILED = "The background service could not be read.";
const restartAndRemoveOffered = (a: Awaited<ReturnType<typeof app>>): boolean[] => ["restart-service", "remove-service"].map(id => (a.node(id) as HTMLButtonElement).closest("[hidden]") === null && !(a.node(id) as HTMLButtonElement).disabled);
type RestartApp = Awaited<ReturnType<typeof app>>;
const mountRestart = (options: Parameters<typeof restartService>[0]): Promise<RestartApp> =>
  app({ installed: true, connected: true, serviceControl: restartService(options), homeStatus: inventoryStatus("one") });
const serviceLine = (a: RestartApp): string => a.node("service-portrait").textContent ?? "";
const newControls = (a: RestartApp): boolean[] => ["restart-service", "remove-service", "stop-service"].map(id => {
  const control = a.node(id) as HTMLButtonElement;
  return control.closest("[hidden]") === null && !control.disabled;
});
/** Read A starts before the Restart is confirmed, and is held; the Restart then succeeds. */
const restartWhileReadHeld = async (a: RestartApp): Promise<void> => {
  await a.click("view-settings");
  a.options.homeStatus = inventoryStatus("two");
  await a.push();
  await a.click("restart-service");
  await a.click("service-manage-confirm");
};

test("restart: a read held after a success that had no read in flight leaves no old summary and no new Restart, Remove or Stop until it answers", async () => {
  const holdAfter = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdAfter, counts });
  try {
    await a.click("view-settings");
    assert.match(serviceLine(a), /version 0\.192\.1/, "the first read is shown");
    assert.deepEqual(newControls(a), [true, true, true], "before the Restart, Restart, Remove and Stop are offered");
    await a.click("restart-service");
    await a.click("service-manage-confirm");
    assert.equal(counts.reads, 2, "a read started after the success");
    assert.ok(serviceLine(a).includes(CHECKING), "after the success Settings says it is checking, and not the answer from before the Restart");
    assert.deepEqual(newControls(a), [false, false, false], "no new Restart, Remove or Stop is offered while the check is held");
    holdAfter.release(versioned([FIRST], "0.193.0"));
    await settle();
    assert.match(serviceLine(a), /version 0\.193\.0/, "the answer made after the success is shown");
    assert.deepEqual(newControls(a), [true, true, true], "the controls are offered again");
  } finally { a.dom.window.close(); }
});

test("restart: a read that started before the success is held, and Settings says it is checking and offers no new Restart, Remove or Stop", async () => {
  const holdOlder = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdOlder, counts });
  try {
    await restartWhileReadHeld(a);
    assert.equal(counts.reads, 2, "the older read started before the confirm press and is held");
    assert.ok(serviceLine(a).includes(CHECKING), "after the success Settings says it is checking, and not the answer from before the Restart");
    assert.deepEqual(newControls(a), [false, false, false], "no new Restart, Remove or Stop is offered");
  } finally { a.dom.window.close(); }
});

test("restart: the older read answering does not satisfy the check, and a read made after the success does", async () => {
  const holdOlder = hold<Record<string, unknown>>();
  const holdAfter = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdOlder, holdAfter, counts });
  try {
    await restartWhileReadHeld(a);
    holdOlder.release(versioned([FIRST], "0.192.9"));
    await settle();
    assert.equal(counts.reads, 3, "a read started after the success, once the older read answered");
    assert.ok(!serviceLine(a).includes("0.192.9"), "the older read's answer is not shown as the service's state");
    assert.deepEqual(newControls(a), [false, false, false], "no new Restart, Remove or Stop is offered until the later read answers");
    holdAfter.release(versioned([FIRST], "0.193.0"));
    await settle();
    assert.match(serviceLine(a), /version 0\.193\.0/, "the answer made after the success is shown");
    assert.deepEqual(newControls(a), [true, true, true], "the controls are offered again");
  } finally { a.dom.window.close(); }
});

test("restart: Settings closed and opened again before the older read answers says it is checking, and the older answer does not end the check", async () => {
  const holdOlder = hold<Record<string, unknown>>();
  const holdAfter = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdOlder, holdAfter, counts });
  try {
    await restartWhileReadHeld(a);
    await a.click("view-connection");
    assert.equal(counts.reads, 2, "no read starts while Settings is closed");
    await a.click("view-settings");
    assert.ok(serviceLine(a).includes(CHECKING), "reopened, Settings says it is checking, and not the answer from before the Restart");
    assert.deepEqual(newControls(a), [false, false, false], "no new Restart, Remove or Stop is offered after reopening");
    holdOlder.release(versioned([FIRST], "0.192.9"));
    await settle();
    assert.equal(counts.reads, 3, "a read started after the success once the older read answered");
    assert.ok(!serviceLine(a).includes("0.192.9"), "the older read's answer is not shown as the service's state");
    holdAfter.release(versioned([FIRST], "0.193.0"));
    await settle();
    assert.match(serviceLine(a), /version 0\.193\.0/, "the answer made after the success is shown");
    assert.deepEqual(newControls(a), [true, true, true], "the controls are offered again");
  } finally { a.dom.window.close(); }
});

test("restart: Settings closed while the older read answers, then opened, starts a read and says it is checking until that read answers", async () => {
  const holdOlder = hold<Record<string, unknown>>();
  const holdAfter = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdOlder, holdAfter, counts });
  try {
    await restartWhileReadHeld(a);
    await a.click("view-connection");
    holdOlder.release(versioned([FIRST], "0.192.9"));
    await settle();
    assert.equal(counts.reads, 2, "no read starts while Settings is closed, and the older answer does not start one");
    await a.click("view-settings");
    assert.equal(counts.reads, 3, "opening Settings starts a read after the success");
    assert.ok(serviceLine(a).includes(CHECKING), "reopened, Settings says it is checking, and not the older read's answer");
    assert.deepEqual(newControls(a), [false, false, false], "no new Restart, Remove or Stop is offered after reopening");
    holdAfter.release(versioned([FIRST], "0.193.0"));
    await settle();
    assert.match(serviceLine(a), /version 0\.193\.0/, "the answer made after the success is shown");
    assert.deepEqual(newControls(a), [true, true, true], "the controls are offered again");
  } finally { a.dom.window.close(); }
});

// GUARD, predicted GREEN at main: with no Restart, a background read that is held leaves the summary and the controls as they were, and its answer is shown when it arrives.
// It turns red if a product retires the summary on any read and not only after a successful Restart.
test("restart: an ordinary background read leaves the summary and the controls alone while it is held, and shows its answer", async () => {
  const holdOlder = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdOlder, counts });
  try {
    await a.click("view-settings");
    a.options.homeStatus = inventoryStatus("two");
    await a.push();
    assert.equal(counts.reads, 2, "a background read started and is held");
    assert.match(serviceLine(a), /version 0\.192\.1/, "the summary is the one already shown");
    assert.deepEqual(newControls(a), [true, true, true], "Restart, Remove and Stop are offered");
    holdOlder.release(versioned([FIRST], "0.192.9"));
    await settle();
    assert.match(serviceLine(a), /version 0\.192\.9/, "the background read's answer is shown");
    assert.deepEqual(newControls(a), [true, true, true], "the controls are offered");
  } finally { a.dom.window.close(); }
});

// GUARD, predicted GREEN at main: a question that is open stays as it is while a background read is held and when it answers. It turns red if a product closes or rewrites an open question on a read.
test("restart: an open question is unchanged while a background read is held and when it answers", async () => {
  const holdOlder = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdOlder, counts });
  try {
    await a.click("view-settings");
    a.options.homeStatus = inventoryStatus("two");
    await a.push();
    await a.click("restart-service");
    assert.deepEqual(reviewLabels(a), [FIRST.label], "the question names the agent");
    assert.equal((a.node("service-manage-confirm") as HTMLButtonElement).disabled, false, "Confirm is offered while the read is held");
    holdOlder.release(versioned([FIRST], "0.192.9"));
    await settle();
    assert.deepEqual(reviewLabels(a), [FIRST.label], "the question is unchanged after the read answers");
    assert.equal((a.node("service-manage-confirm") as HTMLButtonElement).disabled, false, "Confirm is offered after the read answers");
  } finally { a.dom.window.close(); }
});

// A read made after the success that fails ends the check with the Repair outcome the app already shows, and that outcome offers Repair and no new Restart or Remove. Predicted RED at main at
// its first assertion: Settings keeps the answer from before the Restart while the read is held. Its later lines pass at main when the read is not held, so they guard the fix and do not detect a defect.
test("restart: a read made after the success that fails ends the check with Repair, and offers no new Restart or Remove", async () => {
  const holdAfter = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdAfter, counts });
  try {
    await a.click("view-settings");
    await a.click("restart-service");
    await a.click("service-manage-confirm");
    assert.equal(counts.reads, 2, "a read started after the success");
    assert.ok(serviceLine(a).includes(CHECKING), "after the success Settings says it is checking, and not the answer from before the Restart");
    holdAfter.release(UNREADABLE_REPLY);
    await settle();
    assert.ok(!serviceLine(a).includes(CHECKING), "the failed read ends the check");
    assert.ok(serviceLine(a).includes(READ_FAILED), "Settings says the service could not be read");
    assert.equal(a.node("service-manage-action").textContent, "Repair", "the outcome offers Repair");
    assert.equal((a.node("service-manage-action") as HTMLButtonElement).closest("[hidden]"), null, "Repair is offered");
    assert.deepEqual(restartAndRemoveOffered(a), [false, false], "no new Restart or Remove is offered");
  } finally { a.dom.window.close(); }
});

// A read that started before the success and fails cannot end the check. Settings keeps saying it is checking, shows no Repair outcome, a read starts after the success, and its answer ends the check.
// Predicted RED at main at the read count: the older read's failure ends in the Repair outcome and no read is started after it.
test("restart: a read that started before the success and fails does not end the check, and a read made after the success does", async () => {
  const holdOlder = hold<Record<string, unknown>>();
  const holdAfter = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdOlder, holdAfter, counts });
  try {
    await restartWhileReadHeld(a);
    holdOlder.release(UNREADABLE_REPLY);
    await settle();
    assert.equal(counts.reads, 3, "a read started after the success once the older read failed");
    assert.ok(serviceLine(a).includes(CHECKING), "Settings says it is checking: the older failure does not end the check");
    assert.ok(!serviceLine(a).includes(READ_FAILED), "the older failure is not shown as the service's state");
    assert.notEqual(a.node("service-manage-action").textContent, "Repair", "no Repair outcome is offered for the older failure");
    assert.deepEqual(newControls(a), [false, false, false], "no new Restart, Remove or Stop is offered while the later read is held");
    holdAfter.release(versioned([FIRST], "0.193.0"));
    await settle();
    assert.match(serviceLine(a), /version 0\.193\.0/, "the answer made after the success is shown");
    assert.deepEqual(newControls(a), [true, true, true], "the controls are offered again");
  } finally { a.dom.window.close(); }
});

// The read made after the success differs from the first in its agent, and so in the history warning of a new Restart. The summary shows the new agent and not the old host, and a Restart asked
// after the check lists the new agent with the warning. Predicted RED at main at the first assertion, the same as the cells above; the lines after it are what the fixed product must satisfy.
test("restart: after the check ends, Settings shows the changed agent and a new Restart asks about it with the history warning", async () => {
  const holdAfter = hold<Record<string, unknown>>();
  const counts = { reads: 0 };
  const a = await mountRestart({ holdAfter, counts, firstRows: [HOST_ROW], laterRows: [SECOND] });
  try {
    await a.click("view-settings");
    assert.ok(portraitText(a).includes(HOST_ROW.label), "before the Restart, Settings lists the agent host");
    await a.click("restart-service");
    await a.click("service-manage-confirm");
    assert.ok(serviceLine(a).includes(CHECKING), "after the success Settings says it is checking, and not the answer from before the Restart");
    assert.ok(!portraitText(a).includes(HOST_ROW.label), "the host from before the Restart is not listed while the check is held");
    holdAfter.release(versioned([SECOND], "0.193.0"));
    await settle();
    assert.match(serviceLine(a), /version 0\.193\.0/, "the answer made after the success is shown");
    assert.ok(portraitText(a).includes(SECOND.label) && !portraitText(a).includes(HOST_ROW.label), "Settings lists the changed agent and not the host");
    await a.click("restart-service");
    assert.deepEqual(reviewLabels(a), [SECOND.label], "a new Restart asks about the changed agent");
    assert.ok((a.node("service-manage-copy").textContent ?? "").includes("Some agents may lose their conversation history"), "the question carries the history warning");
    assert.ok((a.node("service-manage-title").getAttribute("aria-describedby") ?? "").split(/\s+/).includes("service-manage-copy"), "the heading points at the warning");
  } finally { a.dom.window.close(); }
});
