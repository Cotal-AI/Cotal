import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AppUpdateReceipt } from "../src/app-update";
import { COTAL_CLOUD_IDP, type Frame, type Request } from "../src/model.ts";

// A person on Agent apps starts an app's Install or Sign in. While it is held, an older background service on this Mac goes
// idle and the window starts its own service setup. The app's line must stay on Agent apps; Home shows the service's own line.
// The built renderer runs as it ships; only the native boundary and the clock are simulated.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const bundle = build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } }).then(output => {
  assert.ok(!Array.isArray(output) && "output" in output);
  const entry = output.output.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry && "code" in entry); return entry.code;
});

const APP = "0.205.1", OLDER = "0.205.0";
const CONNECTING = "Connecting this computer";
const receipt = { schema: 1, from: OLDER, target: APP, phase: "installed", reopen: true, relaunchPending: true, reason: null } as unknown as AppUpdateReceipt;
const manager = { space: "team", state: "answering", instanceId: "m1", hostingIntent: true, connectors: [{ agent: "claude", state: "available" }] };
const account = { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] };
const runningWriter = [{ space: "team", state: "read", agents: [{ name: "writer", lifecycleUid: "lc-writer", application: "codex", cwd: "/Users/test/work", startedAt: "2026-12-12T10:00:00.000Z", state: "running" }] }];
const apps = [
  { name: "codex", title: "Codex", maker: "OpenAI", state: "signed-out", version: "0.156.1", install: { source: "chatgpt.com" }, signIn: true },
  { name: "jcode", title: "Jcode", maker: "Jeremy Huang", state: "missing", missing: ["jcode"], install: { source: "jcode.sh" } },
];

/** The app operation the person starts, and what the service's agent list says while it is held. */
type Operation = { op: "agent-app-install"; name: "jcode"; button: string; line: string } | { op: "agent-app-sign-in"; name: "codex"; button: string; line: string };
const install: Operation = { op: "agent-app-install", name: "jcode", button: "Install: Jcode", line: "Installing Jcode from jcode.sh…" };
const signIn: Operation = { op: "agent-app-sign-in", name: "codex", button: "Sign in: Codex", line: "Sign in to Codex in your browser." };
/** "offline": no agent runs, and the space reports this computer offline, which disables Connect (main.ts:1336-1337). */
type Agents = "idle" | "running" | "unreadable" | "offline";

async function app(operation: Operation, agents: Agents, appRefused = false, withReceipt = true, fromStart = false) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window, doc = win.document as Document;
  const calls: Request[] = [];
  let now = Date.now(), nextTimer = 0;
  const timers = new Map<number, { at: number; every?: number; fn: (...args: unknown[]) => void; args: unknown[] }>();
  win.Date.now = () => now;
  win.setTimeout = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => { timers.set(++nextTimer, { at: now + Number(ms), fn, args }); return nextTimer; };
  win.setInterval = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => { timers.set(++nextTimer, { at: now + Number(ms), every: Math.max(1, Number(ms)), fn, args }); return nextTimer; };
  win.clearTimeout = win.clearInterval = (id: number) => { timers.delete(id); };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (let fired = 0; ; fired++) {
      if (fired >= 5000) throw new Error(`the window's timers fired 5000 times before ${ms} ms passed`);
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
      if (!due) break;
      const [id, timer] = due;
      now = Math.max(now, timer.at);
      if (timer.every) timer.at = now + timer.every; else timers.delete(id);
      timer.fn(...timer.args);
      await settle();
    }
    now = end;
  };
  Object.defineProperty(win.navigator, "clipboard", { value: { writeText: async () => {} } });
  win.HTMLImageElement.prototype.decode = async () => {};
  // jsdom has no matchMedia; the agent list asks it before removing the row of an agent that stopped (agents.ts:107).
  win.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  // Until the person starts the app operation, an agent runs, so the window sends no setup of its own.
  let started = false, releaseApp: (() => void) | undefined, setupHeld: (() => void) | undefined, repairHeld: (() => void) | undefined;
  /** When armed, the next agent-apps list read waits until released, so a cell can see the line shown while it is pending. */
  let holdNextList = false, listHeld: (() => void) | undefined;
  /** The service's app list: an app operation that succeeds changes it, as the service's own list would. */
  let listed: Record<string, unknown>[] = apps.map(item => ({ ...item }));
  const callbacks = new Map<number, (frame: unknown) => void>(); let next = 0;
  const ok = (result: Record<string, unknown>): Frame => ({ v: 1, event: "result", ok: true, result });
  const status = () => ({
    state: "ready", version: OLDER, managers: [manager],
    account: started && agents === "offline" ? { ...account, spaces: [{ space: "team", desired: true, observed: "offline" }] } : account,
    agents: !started && !fromStart || agents === "running" ? runningWriter : agents === "unreadable" ? [{ space: "team", state: "unreadable" }] : [],
  });
  win.isTauri = true;
  win.__TAURI_INTERNALS__ = {
    transformCallback(fn: (frame: unknown) => void) { callbacks.set(++next, fn); return next; }, unregisterCallback() {},
    async invoke(cmd: string, args: { request?: Request & { ownership?: boolean; name?: string } } = {}) {
      if (cmd === "plugin:event|listen") return ++next;
      if (cmd === "desktop_presence") return { loginEnabled: false, relocationOffer: false, pinOffer: false, pinMessage: "" };
      if (cmd === "take_command_line_note") return false;
      if (cmd === "app_update_check" || cmd === "app_update_apply") return { phase: "unconfigured" };
      if (cmd === "app_update_receipt") return withReceipt ? receipt : undefined;
      if (cmd === "app_update_service_record") return null;
      if (cmd === "app_platform") return "darwin";
      if (cmd === "open_browser") return null;
      if (cmd !== "daemon_request") return null;
      const r = args.request!; calls.push(r);
      if (r.op === "about" && r.ownership) return ok({ ownership: { state: "same-installation" } });
      if (r.op === "about") return ok({ version: APP, machine: "My computer", platform: "darwin", arch: "arm64", memoryBytes: 36 * 1024 ** 3 });
      if (r.op === "command-line") return ok({ launchers: [] });
      if (r.op === "update-policy") return ok({ auto: true, notify: true });
      if (r.op === "update-latest") return ok({ version: APP, checkedAt: now });
      if (r.op === "name") return ok({ computer: "My computer" });
      if (r.op === "spaces") return ok({ signedInProviders: [COTAL_CLOUD_IDP], spaces: [{ space: "team", label: "My team", mode: "user", idp: COTAL_CLOUD_IDP, catalogId: "sp_team", kind: "team", role: "owner" }] });
      if (r.op === "agent-apps") {
        if (holdNextList) { holdNextList = false; await new Promise<void>(resolve => { listHeld = resolve; }); }
        return ok({ apps: listed, management: "service" });
      }
      if (r.op === "status") return ok(status());
      if (r.op === "status-watch") {
        const native = { code: "VERSION_MISMATCH", detail: { watchMode: "version-mismatch", appVersion: APP, daemonVersion: OLDER } };
        return { v: 1, event: "result", ok: false, error: { code: "VERSION_MISMATCH", message: "The running daemon and this app have different versions. Update them together before making changes.", native }, result: { status: status() } } satisfies Frame;
      }
      if (r.op === operation.op) {
        started = true;
        await new Promise<void>(resolve => { releaseApp = resolve; });
        if (appRefused) return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: operation.op === "agent-app-install" ? "the installer stopped with exit code 1" : "The sign-in did not finish." } } satisfies Frame;
        const changed = { ...apps.find(item => item.name === operation.name)!, state: operation.op === "agent-app-install" ? "installed" : "signed-in", version: "1.0.0" };
        delete (changed as { missing?: unknown }).missing;
        listed = listed.map(item => item.name === operation.name ? changed : item);
        return ok({ app: changed });
      }
      if (r.op === "setup") { await new Promise<void>(resolve => { setupHeld = resolve; }); return ok({ launchReady: true, manager }); }
      if (r.op === "repair-plan") { await new Promise<void>(resolve => { repairHeld = resolve; }); return ok({ digest: "0".repeat(64), steps: [{ step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." }] }); }
      return { v: 1, event: "result", ok: false, error: { code: "UNKNOWN_OP", message: "not simulated" } } satisfies Frame;
    },
  };
  win.eval(await bundle); await settle();
  const node = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
  const count = (op: string) => calls.filter(call => call.op === op).length;
  /** The progress line Agent apps shows, if any. */
  const appsLine = () => node("apps-panel").querySelector("[data-action-progress]")?.textContent ?? null;
  const pressApp = async () => {
    // The row's own action, not its "Open … setup" button or anything in the detail view.
    const button = [...node("app-list").querySelectorAll<HTMLButtonElement>(".app-action button")].find(item => item.getAttribute("aria-label") === operation.button);
    assert.ok(button, `the row offers ${operation.button}`);
    button.click(); await settle();
    return button;
  };
  const finishApp = async () => { assert.ok(releaseApp, "the app operation is held"); releaseApp(); await settle(); };
  const finishSetup = async () => { setupHeld?.(); await settle(); };
  /** The app's own row status: its result, which "no progress line" must leave in place. */
  const rowStatus = () => node("app-list").querySelector<HTMLElement>(`[data-app="${operation.name}"] .app-status`)?.textContent ?? null;
  /** What Home shows, read on Home and then returning to Agent apps: its card and every visible progress line. Home's truthful
   *  service status is the card; a generic progress line beside it would be a second, competing message. */
  const homeThere = async () => {
    node<HTMLButtonElement>("view-connection").click(); await settle();
    const seen = { title: node("connection-title").textContent, description: node("connection-description").textContent,
      progressLines: [...node("connection-view").querySelectorAll<HTMLElement>("[data-action-progress]")].filter(line => !line.closest("[hidden]")).map(line => line.textContent) };
    node<HTMLButtonElement>("view-apps").click(); await settle();
    return seen;
  };
  /** Every visible progress line in a pane. */
  const linesIn = (pane: string) => [...node(pane).querySelectorAll<HTMLElement>("[data-action-progress]")].filter(line => !line.closest("[hidden]")).map(line => line.textContent);
  const setupRequests = () => calls.filter(call => call.op === "setup").map(call => JSON.parse(JSON.stringify(call)));
  const finishRepair = async () => { repairHeld?.(); await settle(); };
  const holdList = () => { holdNextList = true; };
  const releaseList = async () => { holdNextList = false; listHeld?.(); listHeld = undefined; await settle(); };
  /** Every request the window sent, by op, in order of first use. */
  const ops = () => Object.fromEntries(calls.reduce((seen, call) => seen.set(call.op, (seen.get(call.op) ?? 0) + 1), new Map<string, number>()));
  return { dom, node, count, advance, appsLine, homeThere, rowStatus, pressApp, finishApp, finishSetup, linesIn, setupRequests, finishRepair, ops, holdList, releaseList };
}

/** Home tells the truth about the service with its own card, as it does on main with an installed update receipt
 *  ("Cotal is updating", "Restarting the background service…"), and shows no second, generic Connecting line beside it. */
function homeTruthful(home: { title: string | null; description: string | null; progressLines: (string | null)[] }): void {
  assert.equal(home.title, "Cotal is updating", "Home's card shows the service's own status");
  assert.equal(home.description, "Restarting the background service…");
  assert.deepEqual(home.progressLines.filter(line => line === CONNECTING), [], "no generic Connecting line competes with the card");
}

/** A run's receipt keeps a line that starts with FAILED but not the assertion message: print both, with what the window
 *  showed, then fail as before. */
function failed(a: Awaited<ReturnType<typeof app>>, error: unknown): never {
  const text = (id: string) => a.node(id)?.textContent ?? null;
  const state = { setups: a.count("setup"), apps: a.appsLine(), title: text("connection-title"), description: text("connection-description"),
    tab: ["view-connection", "view-apps", "view-settings"].find(id => a.node(id)?.getAttribute("aria-selected") === "true"),
    connectDisabled: a.node<HTMLButtonElement>("connect")?.disabled,
    // The terms of Connect's disabled rule (main.ts:1337), read through controls that carry them: other-host is `busy`
    // alone, sync is `busy || !ready`, and the label names selectionPending and addingSpace.
    terms: { busy: a.node<HTMLButtonElement>("other-host")?.disabled, busyOrNotReady: a.node<HTMLButtonElement>("sync")?.disabled,
      space: a.node<HTMLSelectElement>("space")?.value, connectLabel: text("connect"), notice: text("notice"), detail: (text("refusal-detail") ?? "").slice(0, 160) },
    ops: a.ops(), rows: [...a.node("app-list").querySelectorAll<HTMLElement>("[data-app]")].map(row => `${row.dataset.app}:${row.querySelector(".app-status")?.textContent ?? ""}`) };
  console.log(`  FAILED: ${error instanceof Error ? error.message.split("\n")[0] : String(error)} ${JSON.stringify(state).slice(0, 1400)}`);
  throw error;
}

/** Prints what a cell compares, so a run shows it whether the cell passes or fails. */
function shown<T>(label: string, value: T): T {
  console.log(`  ${label}: ${JSON.stringify(value)}`);
  return value;
}

/** Open Agent apps, start the operation, let 130 s of status reads pass while it is held, and read both panes. A case about the
 *  app's own line checks its exact words when it starts; a control, whose subject is something else, only needs a line to show,
 *  and gets back the line that showed so it can check that the same line stays. */
async function overlap(a: Awaited<ReturnType<typeof app>>, operation: Operation, exact = true): Promise<string | null> {
  await a.advance(1_000);
  a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
  await a.pressApp();
  const started = shown("Agent apps line when the operation starts", a.appsLine());
  if (exact) assert.equal(started, operation.line, "the app's line shows when it starts");
  else assert.ok(started, "a line shows when the operation starts");
  await a.advance(130_000);
  return started;
}

for (const waiting of [false, true]) test(`the sidebar's Agent apps goes back to the list from Codex's page${waiting ? " while its sign-in waits" : ""}`, async () => {
  const a = await app(signIn, "running");
  try {
    const showing = () => ({ page: !a.node("app-detail").hidden, list: !a.node("app-list").hidden });
    await a.advance(1_000);
    a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
    if (waiting) await a.pressApp();
    a.node("app-list").querySelector<HTMLButtonElement>('[data-app="codex"] .app-open')!.click(); await settle();
    assert.deepEqual(showing(), { page: true, list: false }, "Codex's page is open");
    a.node<HTMLButtonElement>("view-apps").click(); await settle();
    assert.deepEqual(shown("after the sidebar press", showing()), { page: false, list: true }, "the list is back");
    assert.equal(a.dom.window.document.activeElement, a.node("view-apps"), "focus stays on the sidebar's button");
    assert.equal(a.count(signIn.op), waiting ? 1 : 0, "the press starts and ends no sign-in");
    if (waiting) await a.finishApp();
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

for (const operation of [install, signIn]) {
  const label = operation === install ? "Install: Jcode" : "Sign in: Codex";
  test(`${label} held on Agent apps while the idle older service gets its own setup: the app's line stays on Agent apps`, async () => {
    const a = await app(operation, "idle");
    try {
      await overlap(a, operation);
      const setups = shown("setups by the window while the app operation is held", a.count("setup"));
      assert.equal(setups, 1, "the idle older service gets the window's one setup, as today");
      assert.equal(shown("Agent apps line during the setup", a.appsLine()), operation.line, "Agent apps keeps the app's line");
      assert.equal(a.count(operation.op), 1, "one app request");
      homeTruthful(shown("Home during the setup", await a.homeThere()));
      await a.finishSetup(); await a.finishApp();
      assert.equal(a.count(operation.op), 1, "the app result settles once and nothing is replayed");
      assert.equal(a.count("setup"), 1);
    } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
  });

  for (const agents of ["running", "unreadable"] as const) {
    test(`control: ${label} held on Agent apps with ${agents === "running" ? "an agent running" : "an unreadable agent list"}: no setup, and the app's line stays`, async () => {
      const a = await app(operation, agents);
      try {
        const started = await overlap(a, operation, false);
        assert.equal(shown("setups by the window", a.count("setup")), 0, "no setup is sent");
        assert.equal(shown("Agent apps line", a.appsLine()), started, "the line that showed when it started stays");
        assert.equal(a.count(operation.op), 1, "one app request");
        await a.finishApp();
        assert.equal(a.count(operation.op), 1, "the app result settles once");
      } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
    });
  }
}

// Both orders of completion, with the app's answer a success or a refusal, while the person stays on Agent apps. The app
// request is held before it sends any output, so the only app instruction is the progress line itself.
for (const operation of [install, signIn]) {
  const label = operation === install ? "Install: Jcode" : "Sign in: Codex";
  for (const refused of [false, true]) {
    for (const first of ["setup", "app"] as const) {
      test(`${label} ${refused ? "refused" : "succeeding"}, ${first} answering first, on Agent apps: the app's line shows until the app answers, then neither line lingers, and the app settles once`, async () => {
        const a = await app(operation, "idle", refused);
        try {
          await overlap(a, operation);
          assert.equal(shown("setups by the window", a.count("setup")), 1);
          assert.equal(shown("Agent apps line during the overlap", a.appsLine()), operation.line, "the app's line, not the service's");
          if (first === "setup") {
            await a.finishSetup();
            assert.equal(shown("Agent apps line after setup answered", a.appsLine()), operation.line, "the app still runs, so its line stays");
            await a.finishApp();
          } else {
            await a.finishApp();
            assert.equal(shown("Agent apps line after the app answered, setup still open", a.appsLine()), null, "no pending progress line: the app is done, and the service's line belongs to Home");
            assert.match(shown("the app's row after it answered", a.rowStatus()) ?? "", refused ? /^Couldn’t (install|sign in):/ : /^(Installed|Signed in)/, "the app's own result stays visible");
            homeTruthful(shown("Home while setup is still open", await a.homeThere()));
            await a.finishSetup();
          }
          assert.equal(shown("Agent apps line after both", a.appsLine()), null);
          assert.match(shown("the app's row after both", a.rowStatus()) ?? "", refused ? /^Couldn’t (install|sign in):/ : /^(Installed|Signed in)/, "the app's own result stays visible");
          assert.equal(a.count(operation.op), 1, "the app result settles once and nothing is replayed");
          assert.equal(a.count("setup"), 1);
        } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
      });
    }
  }
}

// Without an installed update receipt the card has no update to report; Home must still say what the service is doing.
for (const operation of [install, signIn]) {
  const label = operation === install ? "Install: Jcode" : "Sign in: Codex";
  test(`${label} held on Agent apps with no installed update receipt: the app's line stays, and Home still shows meaningful service feedback`, async () => {
    const a = await app(operation, "idle", false, false);
    try {
      await overlap(a, operation);
      assert.equal(shown("setups by the window", a.count("setup")), 1);
      assert.equal(shown("Agent apps line during the setup", a.appsLine()), operation.line, "Agent apps keeps the app's line");
      const home = shown("Home during the setup, no receipt", await a.homeThere());
      assert.ok((home.title ?? "").length > 0 && (home.description ?? "").length > 0, "Home's card says something");
      assert.notEqual(home.title, "Welcome to Cotal", "Home does not fall back to the first-run card");
      assert.deepEqual(home.progressLines.filter(line => line === CONNECTING), [], "no generic Connecting line competes with the card");
      await a.finishSetup(); await a.finishApp();
      assert.equal(a.count(operation.op), 1, "the app result settles once");
    } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
  });
}


// Controls that must read the same before and after the change: what a person presses keeps its live line, and the
// window's own setup sends the same one request.
test("control: a person's Connect on Home keeps its Connecting this computer line", async () => {
  const a = await app(install, "running");
  try {
    await a.advance(1_000);
    const connect = a.node<HTMLButtonElement>("connect");
    connect.removeAttribute("hidden"); connect.disabled = false;
    connect.click(); await settle();
    assert.equal(shown("setups after the press", a.count("setup")), 1, "the press sends setup");
    assert.ok(shown("Home progress lines during the press", a.linesIn("connection-view")).includes(CONNECTING), "the pressed Connect shows its line on Home");
    await a.finishSetup();
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: Settings Repair moves to Home and its line comes with it", async () => {
  const a = await app(install, "running");
  try {
    await a.advance(1_000);
    a.node<HTMLButtonElement>("view-settings").click(); await settle();
    a.node<HTMLButtonElement>("settings-repair").click(); await settle();
    assert.equal(a.node("view-connection").getAttribute("aria-selected"), "true", "Repair opened on Home");
    const repairLine = a.node("repair-progress");
    shown("repair line on Home", { text: repairLine.textContent, progress: repairLine.hasAttribute("data-action-progress"), hidden: repairLine.hidden });
    assert.equal(repairLine.textContent, "Checking this computer…");
    assert.equal(repairLine.hasAttribute("data-action-progress"), true, "the repair line carries the progress");
    assert.equal(a.count("setup"), 0);
    await a.finishRepair();
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: Home's Agent apps fix opens Agent apps and its reading line comes with it", async () => {
  const a = await app(install, "running");
  try {
    await a.advance(1_000);
    const recover = a.node<HTMLButtonElement>("recover");
    recover.dataset.action = "apps"; recover.disabled = false; recover.hidden = false;
    a.node("recovery-panel").hidden = false;
    recover.click(); await settle();
    assert.equal(a.node("view-apps").getAttribute("aria-selected"), "true", "Agent apps opened");
    shown("Agent apps lines after the move", a.linesIn("apps-panel"));
    assert.equal(a.count("setup"), 0);
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: the window's own setup sends one setup request, with today's arguments", async () => {
  const a = await app(install, "idle");
  try {
    await overlap(a, install, false);
    const requests = shown("setup requests", a.setupRequests());
    assert.equal(requests.length, 1);
    assert.deepEqual(Object.keys(requests[0]).sort(), ["idp", "op", "space"]);
    assert.equal(requests[0].space, "team");
    assert.equal(requests[0].idp, COTAL_CLOUD_IDP);
    await a.finishSetup(); await a.finishApp();
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

// Home during the window's own setup, with and without an installed update receipt: what main shows today, kept as it is.
for (const withReceipt of [true, false]) {
  test(`control: Home during the window's own setup ${withReceipt ? "with" : "without"} an installed update receipt shows its card and no Connecting line`, async () => {
    const a = await app(install, "idle", false, withReceipt);
    try {
      await overlap(a, install, false);
      assert.equal(a.count("setup"), 1);
      const home = shown(`Home during the setup, ${withReceipt ? "with" : "without"} a receipt`, await a.homeThere());
      if (withReceipt) {
        assert.equal(home.title, "Cotal is updating");
        assert.equal(home.description, "Restarting the background service…");
      } else assert.ok((home.title ?? "").length > 0 && home.title !== "Welcome to Cotal", "Home's card says something");
      assert.deepEqual(home.progressLines.filter(line => line === CONNECTING), [], "no Connecting line on Home");
      await a.finishSetup(); await a.finishApp();
    } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
  });
}

// The six cross-tab transitions: a visible control pressed, the action itself moves to another pane, one live line there.
// Agent apps shows its reading line only while the list read is pending, so that cell holds the next read after the first load.
const crossTab: [string, (a: Awaited<ReturnType<typeof app>>) => Promise<void>, string, (a: Awaited<ReturnType<typeof app>>) => string | null][] = [
  ["Settings Repair from Settings", async a => { a.node<HTMLButtonElement>("view-settings").click(); await settle(); a.node<HTMLButtonElement>("settings-repair").click(); await settle(); }, "view-connection", a => a.node("repair-progress").textContent],
  ["the Settings tab and Repair in one task", async a => { a.node<HTMLButtonElement>("view-settings").click(); a.node<HTMLButtonElement>("settings-repair").click(); await settle(); }, "view-connection", a => a.node("repair-progress").textContent],
  ["Home's recover button to Agent apps", async a => { a.holdList(); const r = a.node<HTMLButtonElement>("recover"); r.dataset.action = "apps"; r.disabled = false; r.hidden = false; a.node("recovery-panel").hidden = false; r.click(); await settle(); }, "view-apps", a => { const lines = a.linesIn("apps-panel"); assert.deepEqual(lines, ["Checking your agent apps…"], "the destination's one reading line while the list read is pending"); return lines[0] ?? null; }],
];
for (const width of [560, 880]) {
  for (const [name, go, tab, line] of crossTab) {
    test(`control at ${width} px: ${name} moves panes and its one live line comes with it`, async () => {
      const a = await app(install, "running");
      try {
        a.dom.window.resizeTo?.(width, 660);
        await a.advance(1_000);
        await go(a);
        assert.equal(a.node(tab).getAttribute("aria-selected"), "true", "the action moved panes");
        const seen = shown(`${name} at ${width} px, the live line`, line(a));
        assert.ok(seen && seen.length > 0, "one live line on the destination");
        assert.equal(a.count("setup"), 0);
        await a.finishRepair();
      } catch (error) { failed(a, error); } finally { await a.releaseList(); a.dom.window.close(); }
    });
  }
}

// A disabled Connect at the window's own call is today's no-op: nothing is sent and the window is not marked busy.
test("control: with Connect disabled when the window would set up an idle older service, nothing is sent and nothing is busy", async () => {
  const a = await app(install, "offline");
  try {
    await overlap(a, install, false);
    const connect = a.node<HTMLButtonElement>("connect");
    shown("Connect disabled while offline", connect.disabled);
    assert.equal(connect.disabled, true, "Connect is disabled while the space is offline");
    assert.equal(shown("setups", a.count("setup")), 0, "nothing is sent");
    assert.equal(shown("Sign in button disabled (the busy flag's effect)", a.node<HTMLButtonElement>("login").disabled), false, "the window is not marked busy");
    assert.equal(a.count(install.op), 1);
    await a.finishApp();
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

// Staying on Home while the window starts its own setup, which is distinct from switching back to Home afterwards.
/** Let an agent stop while the person stays on Home, so the window starts its own setup there, and read Home. */
async function setupOnHome(withReceipt: boolean) {
  const a = await app(install, "idle", false, withReceipt);
  await a.advance(1_000);
  a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
  await a.pressApp();
  a.node<HTMLButtonElement>("view-connection").click(); await settle();
  await a.advance(130_000);
  const home = { title: a.node("connection-title").textContent, description: a.node("connection-description").textContent,
    lines: a.linesIn("connection-view"), stepsShown: !a.node("setup-progress").hidden };
  return { a, home };
}

test("staying on Home with an installed receipt, the window's own setup shows the updating card and no extra Connecting line", async () => {
  const { a, home } = await setupOnHome(true);
  try {
    shown("Home while staying there, with a receipt", home);
    assert.equal(a.count("setup"), 1);
    assert.equal(home.title, "Cotal is updating");
    assert.deepEqual(home.lines.filter(line => line === CONNECTING), [], "only the extra Connecting line goes");
    await a.finishSetup(); await a.finishApp();
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: staying on Home without a receipt, the window's own setup shows the Connect card and its steps", async () => {
  const { a, home } = await setupOnHome(false);
  try {
    shown("Home while staying there, without a receipt", home);
    assert.equal(a.count("setup"), 1);
    assert.equal(home.title, "Connecting this computer");
    assert.equal(home.stepsShown, true, "the setup steps are visible");
    await a.finishSetup(); await a.finishApp();
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

// The Settings row offers its connect fix only while the running count is unknown (main.ts:185-188), so the agent list here
// cannot be read; the window's own setup is held back for the same reason, and only the person's press sends one.
test("control: Settings' service fix for an older service shows one Connecting line on Home and sends one setup", async () => {
  const a = await app(install, "unreadable", false, true, true);
  try {
    await a.advance(130_000);
    assert.equal(a.count("setup"), 0, "the window sends no setup of its own while the agent list cannot be read");
    a.node<HTMLButtonElement>("view-settings").click(); await settle();
    const fix = a.node<HTMLButtonElement>("settings-service-fix");
    shown("Settings service fix", { action: fix.dataset.action, hidden: fix.hidden, disabled: fix.disabled });
    assert.equal(fix.dataset.action, "connect", "the older service offers Settings' connect fix");
    fix.click(); await settle();
    assert.equal(a.node("view-connection").getAttribute("aria-selected"), "true", "it moves to Home");
    assert.equal(shown("setups after the fix", a.count("setup")), 1);
    assert.deepEqual(shown("Home lines after the fix", a.linesIn("connection-view")).filter(line => line === CONNECTING), [CONNECTING], "one foreground Connecting line");
    assert.equal(a.count("restart") + a.count("remove-service"), 0);
    await a.finishSetup();
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});
