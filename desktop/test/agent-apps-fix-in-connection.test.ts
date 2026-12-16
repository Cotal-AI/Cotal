import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { COTAL_CLOUD_IDP, type Frame, type Request } from "../src/model.ts";

// Agent apps can't manage apps because the background service is older or a different version, and offers Fix in Connection.
// On Linux a compatible older service is "ready" for the window (bin/daemon/desktop.ts:571-583), so Connection says it is
// connected. The press must end on a recovery the person can act on. The built renderer runs as it ships; only the native
// boundary and the clock are simulated.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const bundle = build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } }).then(output => {
  assert.ok(!Array.isArray(output) && "output" in output);
  const entry = output.output.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry && "code" in entry); return entry.code;
});

const APP = "0.207.0", OLDER = "0.206.0";
/** The recovery card for each window input, in the app owner's words. */
const RECOVERY = {
  "older-service": { title: "Cotal can’t manage agent apps with this background service", description: "Repair checks the service and shows you what you can change.", label: "Repair", action: "repair" },
  "version-conflict": { title: "The app and background service are different versions", description: "Repair checks the service and shows you what you can change.", label: "Repair", action: "repair" },
} as const;
const OTHER_COPY_TITLE = "Another copy of Cotal runs the background service";
const manager = { space: "team", state: "answering", instanceId: "m1", hostingIntent: true, connectors: [{ agent: "claude", state: "available" }] };
const account = { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] };
const apps = [
  { name: "codex", title: "Codex", maker: "OpenAI", state: "signed-out", version: "0.156.1", install: { source: "chatgpt.com" }, signIn: true },
  { name: "jcode", title: "Jcode", maker: "Jeremy Huang", state: "missing", missing: ["jcode"], install: { source: "jcode.sh" } },
];
/** A plan as bin/daemon/repair.ts:309-314 builds it for a service this copy owns that runs another version. */
const versionPlan = { digest: "d".repeat(64), steps: [
  { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." },
  { step: "service-running", outcome: "fix", found: "The background service runs a different version than this app.", change: "Restart the background service when no agent is running." },
] };

/** What the agent-apps list answers. The two blocked inputs are what the window receives for three daemon causes: missing pickup
 *  support and UNKNOWN_OP both become "older-service" (desktop-app-routing.ts:135, :97), CONFLICT "version-conflict" (:96). */
type List = "older-service" | "version-conflict" | "other-copy-app" | "other-copy-cli" | "service";
/** "initial": the list is blocked from the first read. "focus": it is first supported, and a read on window focus learns the block. */
type Learned = "initial" | "focus";
/** What an ownership read answers: another copy or this one, a lost read, or an answer the window can't read. */
type OwnerAnswer = "another-installation" | "same-installation" | "not-recorded" | "unreadable" | "malformed";

const MUTATIONS = ["setup", "install", "restart", "start", "stop", "repair-apply", "service-disconnect"];
/** Repair's answers after running a plan: everything fixed, or the version step left for a later run. */
const fullResult = { repaired: true, steps: [{ step: "service-running", outcome: "fix", found: "The background service runs a different version than this app.", changed: "The background service was restarted on this version." }] };
const partialResult = { repaired: false, steps: [{ step: "service-running", outcome: "fix", found: "The background service runs a different version than this app.", changed: "Nothing changed." }],
  remaining: [{ step: "service-running", outcome: "fix", found: "The background service runs a different version than this app.", change: "Restart the background service when no agent is running." }] };
/** A plan for a new scope, for Repair again: a different digest and an extra step. */
const widerPlan = { digest: "e".repeat(64), steps: [...versionPlan.steps, { step: "connectors", outcome: "fix", found: "Cotal couldn't set up the agent app connectors on this computer.", change: "Set up the connectors again." }] };

/** `sameVersion`: the service answers on the app's own version, yet the list still says older-service. */
/** `home`: what Home is doing when the press comes. "ready" is a settled, ready Home; "starting" has its agent host starting (Home
 *  says Reconnecting); "first-run" has no account on this computer yet, so Home asks the person to sign in. */
type Home = "ready" | "starting" | "first-run";
/** `holdStartupOwner`: the window's own ownership read at startup is held until the cell releases it. `startupOwner`: what ownership
 *  reads answer until a cell changes it; by default another copy when the list says another copy, else this copy. */
async function app(list: List, learned: Learned = "initial", sameVersion = false, home: Home = "ready", holdStartupOwner = false, startupOwner?: OwnerAnswer) {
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
  win.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  const other = list === "other-copy-app" || list === "other-copy-cli";
  // Repair's replies, which a cell can hold, change or refuse.
  let holdPlan = false, holdApply = false, planReplies = 0, applyRefusal: string | undefined;
  let planQueue: Record<string, unknown>[] = [];
  const nextPlan = () => planQueue.length > 1 ? planQueue.shift()! : planQueue[0] ?? versionPlan;
  let applyResult: Record<string, unknown> = fullResult;
  const planWaiters: (() => void)[] = [], applyWaiters: (() => void)[] = [];
  let blocked = learned === "initial";
  /** What the next list says, when a cell changes it: another reason, or "service" for a list that can manage apps again. */
  let listSays: List | undefined;
  /** A list read that fails, and one that is held until the cell lets it answer. */
  let failList = false, holdList = false;
  const listWaiters: (() => void)[] = [];
  /** The ownership read's answer, when a cell changes it, and whether it is held. */
  let ownerAnswer: OwnerAnswer | undefined = startupOwner;
  let holdOwner = holdStartupOwner;
  const ownerWaiters: (() => void)[] = [];
  const listAnswer = () => {
    const says = listSays ?? list;
    if (says === "service" || !blocked) return { apps, management: "service", serviceAppPickup: true };
    if (says === "other-copy-app" || says === "other-copy-cli") return { apps, management: "other-copy", serviceOwner: { kind: says === "other-copy-app" ? "app" : "cli" } };
    return { apps, management: says };
  };
  const callbacks = new Map<number, (frame: unknown) => void>(); let next = 0;
  const ok = (result: Record<string, unknown>): Frame => ({ v: 1, event: "result", ok: true, result });
  // A compatible older service on Linux: ready, the window does not ask for an update (desktop.ts:578, main.ts:1664).
  const status = () => ({ state: "ready", version: sameVersion ? APP : OLDER, ...(sameVersion ? {} : { compatibleServiceVersion: true }), pid: 4242, startedAt: "2026-12-14T08:00:00.000Z",
    managers: home === "starting" ? [{ ...manager, state: "starting", observedAt: new win.Date(now).toISOString() }] : home === "first-run" ? [] : [manager],
    ...(home === "first-run" ? {} : { account }), agents: [{ space: "team", state: "read", agents: [] }] });
  win.isTauri = true;
  win.__TAURI_INTERNALS__ = {
    transformCallback(fn: (frame: unknown) => void) { callbacks.set(++next, fn); return next; }, unregisterCallback() {},
    async invoke(cmd: string, args: { request?: Request & { ownership?: boolean } } = {}) {
      if (cmd === "plugin:event|listen") return ++next;
      if (cmd === "desktop_presence") return { loginEnabled: false, relocationOffer: false, pinOffer: false, pinMessage: "" };
      if (cmd === "take_command_line_note") return false;
      if (cmd === "app_update_check" || cmd === "app_update_apply") return { phase: "unconfigured" };
      if (cmd === "app_update_receipt" || cmd === "app_update_service_record") return null;
      if (cmd === "app_platform") return "linux";
      if (cmd === "open_browser") return null;
      if (cmd !== "daemon_request") return null;
      const r = args.request!; calls.push(r);
      if (r.op === "about" && r.ownership) {
        if (holdOwner) await new Promise<void>(resolve => ownerWaiters.push(resolve));
        const answer = ownerAnswer ?? (other ? "another-installation" : "same-installation");
        if (answer === "unreadable") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "The installation record could not be read." } } satisfies Frame;
        if (answer === "malformed") return ok({ ownership: { state: "unexpected" } });
        const says = listSays ?? list;
        return ok({ ownership: answer === "another-installation" ? { state: answer, owner: { kind: says === "other-copy-cli" ? "cli" : "app" } } : { state: answer } });
      }
      if (r.op === "about") return ok({ version: APP, machine: "My computer", platform: "linux", arch: "x64", memoryBytes: 16 * 1024 ** 3 });
      if (r.op === "command-line") return ok({ launchers: [] });
      if (r.op === "update-policy") return ok({ auto: true, notify: true });
      if (r.op === "update-latest") return ok({ version: APP, checkedAt: now });
      if (r.op === "name") return ok({ computer: "My computer" });
      if (r.op === "spaces") return ok({ signedInProviders: [COTAL_CLOUD_IDP], spaces: [{ space: "team", label: "My team", mode: "user", idp: COTAL_CLOUD_IDP, catalogId: "sp_team", kind: "team", role: "owner" }] });
      if (r.op === "agent-apps") {
        if (holdList) await new Promise<void>(resolve => listWaiters.push(resolve));
        if (failList) return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "The service could not list your agent apps." } } satisfies Frame;
        return ok(listAnswer());
      }
      if (r.op === "status") return ok(status());
      if (r.op === "status-watch") { callbacks.get((args as { onEvent?: { id: number } }).onEvent?.id ?? -1)?.({ message: { v: 1, event: "status", ok: true, watchMode: "push", result: status() }, index: 0 }); return await new Promise<Frame>(() => {}); }
      if (r.op === "repair-plan") { planReplies++; if (holdPlan) await new Promise<void>(resolve => planWaiters.push(resolve)); return ok(nextPlan()); }
      if (r.op === "repair-apply") {
        if (holdApply) await new Promise<void>(resolve => applyWaiters.push(resolve));
        if (applyRefusal) { const native = applyRefusal; applyRefusal = undefined; return { v: 1, event: "result", ok: false, error: { code: "CONFLICT", message: "The plan changed.", native: { code: native } } } satisfies Frame; }
        return ok(applyResult);
      }
      return { v: 1, event: "result", ok: false, error: { code: "UNKNOWN_OP", message: "not simulated" } } satisfies Frame;
    },
  };
  win.eval(await bundle); await settle();
  const node = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
  const ops = (since = 0) => calls.slice(since).map(call => call.op === "about" && (call as { ownership?: boolean }).ownership ? "ownership" : call.op);
  const card = () => ({
    tab: ["view-connection", "view-apps", "view-settings"].find(id => node(id).getAttribute("aria-selected") === "true"),
    title: node("connection-title").textContent, description: node("connection-description").textContent,
    recover: node("recovery-panel").hidden || node<HTMLButtonElement>("recover").hidden ? null
      : { label: node("recover").textContent, action: node("recover").dataset.action, disabled: node<HTMLButtonElement>("recover").disabled },
    focused: doc.activeElement?.id ?? null, repairOpen: !node("repair-panel").hidden,
  });
  /** Open Agent apps, learn the list as the case says, and optionally open an app's detail. */
  const openApps = async (onDetail: boolean) => {
    await advance(1_000);
    node<HTMLButtonElement>("view-apps").click(); await advance(1_000);
    if (learned === "focus") {
      // The window re-reads the list on focus. Wait, within a bound, until the panel shows what that read said: Fix in Connection
      // once a blocked list has been applied. If it never does, the cell's own check says what was found.
      const before = calls.filter(call => call.op === "agent-apps").length;
      blocked = true; win.dispatchEvent(new win.Event("focus"));
      for (let step = 0; step < 30 && (calls.filter(call => call.op === "agent-apps").length === before || node("apps-fix-connection").hidden); step++) await advance(1_000);
    }
    if (onDetail) { node("app-list").querySelector<HTMLButtonElement>('[data-app="jcode"] .app-open')?.click(); await settle(); }
  };
  /** End the window with nothing of its own still running: let pending replies and their renders finish, then close it. A read
   *  left running after the cell ends would act on a closed window and could fail the next cell for this one's reason. */
  const end = async () => {
    holdPlan = holdApply = holdList = holdOwner = false;
    for (const resolve of [...planWaiters.splice(0), ...applyWaiters.splice(0), ...listWaiters.splice(0), ...ownerWaiters.splice(0)]) resolve();
    await advance(2_000); await settle(); dom.window.close();
  };
  const repair = {
    holdPlan: () => { holdPlan = true; }, holdApply: () => { holdApply = true; },
    releasePlan: async () => { holdPlan = false; for (const resolve of planWaiters.splice(0)) resolve(); await advance(1_000); },
    releaseApply: async () => { holdApply = false; for (const resolve of applyWaiters.splice(0)) resolve(); await advance(1_000); },
    plans: (...plans: Record<string, unknown>[]) => { planQueue = plans; },
    result: (value: Record<string, unknown>) => { applyResult = value; },
    refuseApplyOnce: (native: string) => { applyRefusal = native; },
    planReplies: () => planReplies,
  };
  /** Make Agent apps blocked again on its next list read, as a newer refusal would. */
  const block = () => { blocked = true; };
  /** Control what the next lists and ownership reads answer, and when. */
  const service = {
    listSays: (says: List) => { listSays = says; blocked = true; },
    failList: (on: boolean) => { failList = on; },
    holdList: () => { holdList = true; },
    releaseList: async () => { holdList = false; for (const resolve of listWaiters.splice(0)) resolve(); await advance(1_000); },
    ownerAnswer: (answer: OwnerAnswer) => { ownerAnswer = answer; },
    /** Hold the ownership reads asked for from now on, or, with false, let new ones answer while held ones stay held. */
    holdOwner: (on = true) => { holdOwner = on; },
    releaseOwner: async () => { holdOwner = false; for (const resolve of ownerWaiters.splice(0)) resolve(); await settle(); await advance(1_000); },
    /** Let only the oldest held ownership read answer; later ones stay held. */
    releaseOldestOwner: async () => { ownerWaiters.shift()?.(); await settle(); await advance(1_000); },
  };
  return { dom, node, advance, card, ops, openApps, calls, end, repair, block, service, unblock: () => { blocked = false; } };
}

/** The window's width as the layout reads it. jsdom lays nothing out, so true geometry is the hosted render's to check. */
function setWidth(a: Awaited<ReturnType<typeof app>>, width: number): void {
  Object.defineProperty(a.dom.window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(a.dom.window, "innerHeight", { value: 660, configurable: true });
}

/** Prints what a cell compares as one FAILED line the run's receipt keeps, then fails as before. */
function check(label: string, a: Awaited<ReturnType<typeof app>>, since: number, assertion: () => void): void {
  try { assertion(); }
  catch (error) {
    // One short line per failing cell: the receipt keeps 60 lines per step, so all of them have to fit.
    const c = a.card();
    console.log(`  FAILED: ${label}: ${error instanceof Error ? error.message.split("\n")[0].slice(0, 80) : String(error)} ${JSON.stringify({ tab: c.tab, title: c.title, recover: c.recover?.action ?? null, ops: a.ops(since).slice(-6) })}`);
    throw error;
  }
}

const groups: [string, "older-service" | "version-conflict"][] = [
  ["an older service (missing app pickup support or UNKNOWN_OP; the window receives both as older-service)", "older-service"],
  ["a different service version (CONFLICT; the window receives version-conflict)", "version-conflict"],
];
for (const [cause, input] of groups) {
  for (const onDetail of [false, true]) for (const learned of ["initial", "focus"] as const) for (const width of [560, 880]) {
    test(`${cause}, from ${onDetail ? "an app's detail" : "the list"}, ${learned === "focus" ? "learned on focus" : "from the first read"}, at ${width} px: Fix in Connection ends on Repair`, async () => {
      const a = await app(input, learned);
      try {
        setWidth(a, width);
        await a.openApps(onDetail);
        const fix = a.node<HTMLButtonElement>("apps-fix-connection");
        check("Fix in Connection is offered", a, 0, () => assert.equal(fix.hidden, false));
        const since = a.calls.length;
        fix.click(); await a.advance(1_000);
        const expected = RECOVERY[input];
        check(`${input} after the press`, a, since, () => {
          const seen = a.card();
          assert.equal(seen.tab, "view-connection");
          assert.equal(seen.focused, "connection-title", "the heading has focus");
          assert.deepEqual({ title: seen.title, description: seen.description }, { title: expected.title, description: expected.description });
          assert.deepEqual(seen.recover, { label: expected.label, action: expected.action, disabled: false });
          assert.deepEqual(a.ops(since).filter(op => op === "agent-apps" || op === "ownership" || op === "repair-plan" || MUTATIONS.includes(op)), [], "the press reads nothing and starts nothing");
        });
        // The card stays while the status says the same.
        const before = a.card(), sinceStatus = a.calls.length;
        await a.advance(61_000);
        check("the card survives an unchanged status", a, sinceStatus, () => {
          assert.deepEqual({ title: a.card().title, recover: a.card().recover }, { title: before.title, recover: before.recover });
          assert.deepEqual(a.ops(sinceStatus).filter(op => MUTATIONS.includes(op) || op === "repair-plan"), []);
        });
      } finally { await a.end(); }
    });
  }
}

for (const [cause, input] of groups) {
  test(`${cause}: Repair, pressed on that card, plans once with a version step and applies nothing`, async () => {
    const a = await app(input);
    try {
      await a.openApps(false);
      a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
      const since = a.calls.length;
      a.node<HTMLButtonElement>("recover").click(); await a.advance(1_000);
      check(`${input}, Repair pressed`, a, since, () => {
        assert.equal(a.ops(since).filter(op => op === "repair-plan").length, 1, "one plan");
        assert.deepEqual(a.ops(since).filter(op => MUTATIONS.includes(op)), [], "nothing is applied or started");
        assert.equal(a.card().repairOpen, true, "the review opens");
        assert.match(a.node("repair-panel").textContent ?? "", /runs a different version than this app/, "the plan's version step is shown");
      });
    } finally { await a.end(); }
  });

  test(`${cause}: a newer supported list retires the card`, async () => {
    const a = await app(input);
    try {
      await a.openApps(false);
      a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
      // The card must be there first, so its absence afterwards means it was retired, not that it never showed.
      check(`${input}, before the supported list`, a, 0, () => assert.equal(a.card().title, RECOVERY[input].title, "the card shows before the newer list"));
      a.unblock();
      a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
      a.node<HTMLButtonElement>("view-connection").click(); await a.advance(1_000);
      check(`${input}, after a supported list`, a, 0, () => {
        assert.notEqual(a.card().title, RECOVERY[input].title, "the stale card is gone");
        assert.equal(a.node<HTMLButtonElement>("apps-fix-connection").hidden, true);
      });
    } finally { await a.end(); }
  });
}

// The card names the capability, not a version direction: with the service already on the app's version, an older-service list still
// gets the same card, and nothing says the service is too old, sets it up or applies anything.
test("an older-service list from a service on the app's own version: the same card, nothing too old, no setup or apply", async () => {
  const a = await app("older-service", "initial", true);
  try {
    await a.openApps(false);
    const since = a.calls.length;
    a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
    check("same version, after the press", a, since, () => {
      assert.equal(a.card().title, RECOVERY["older-service"].title);
      assert.doesNotMatch(`${a.card().title} ${a.card().description}`, /too old/i);
      assert.deepEqual(a.ops(since).filter(op => op === "repair-plan" || MUTATIONS.includes(op)), [], "no setup, no plan, no apply");
    });
    await a.advance(61_000);
    check("same version, after an unchanged status", a, since, () => assert.deepEqual(a.ops(since).filter(op => MUTATIONS.includes(op)), []));
  } finally { await a.end(); }
});

// Controls: the card only fills an empty card on a settled, ready Home. A Home already saying something else keeps saying it.
for (const [input, home] of [["older-service", "starting"], ["version-conflict", "starting"], ["older-service", "first-run"], ["version-conflict", "first-run"]] as const) {
  test(`control: ${input}, pressed while Home ${home === "starting" ? "has its agent host starting" : "has no account yet"}: Home keeps what it said`, async () => {
    const expected = await (async () => { const b = await app(input, "initial", false, home); try { await b.advance(2_000); return { word: b.node("sidebar-status-word").textContent, title: b.card().title, recover: b.card().recover, signIn: !b.node("sign-in-panel").hidden }; } finally { await b.end(); } })();
    const a = await app(input, "initial", false, home);
    try {
      await a.openApps(false);
      const fix = a.node<HTMLButtonElement>("apps-fix-connection");
      if (!fix.hidden) { fix.click(); await a.advance(1_000); }
      const since = a.calls.length;
      check(`${input}, ${home}`, a, since, () => {
        assert.deepEqual({ word: a.node("sidebar-status-word").textContent, title: a.card().title, recover: a.card().recover, signIn: !a.node("sign-in-panel").hidden }, expected,
          "the same word, card and sign-in as before the press");
        assert.notEqual(a.card().title, RECOVERY[input].title);
      });
    } finally { await a.end(); }
  });
}

// Controls: another copy reaches Repair through the ownership read, as today. The press is not held to the no-read rule here.
for (const list of ["other-copy-app", "other-copy-cli"] as const) {
  for (const onDetail of [false, true]) {
    test(`control: another copy (${list === "other-copy-app" ? "the Cotal app" : "a command-line install"}), from ${onDetail ? "an app's detail" : "the list"}: Fix in Connection reaches Repair`, async () => {
      const a = await app(list);
      try {
        await a.openApps(onDetail);
        const since = a.calls.length;
        a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
        check(`${list} after the press`, a, since, () => {
          assert.equal(a.card().title, OTHER_COPY_TITLE);
          assert.deepEqual(a.card().recover, { label: "Repair", action: "repair", disabled: false });
          assert.deepEqual(a.ops(since).filter(op => MUTATIONS.includes(op)), []);
        });
      } finally { await a.end(); }
    });
  }
}

// Controls: a supported service offers no Fix in Connection, and the row keeps its Install.
for (const onDetail of [false, true]) for (const width of [560, 880]) {
  test(`control: a supported service, from ${onDetail ? "an app's detail" : "the list"}, at ${width} px: no Fix in Connection and Install stays`, async () => {
    const a = await app("service");
    try {
      setWidth(a, width);
      await a.openApps(onDetail);
      check("supported", a, 0, () => {
        assert.equal(a.node<HTMLButtonElement>("apps-fix-connection").hidden, true);
        const root = onDetail ? a.node("app-detail-body") : a.node("app-list").querySelector('[data-app="jcode"]')!;
        const install = [...root.querySelectorAll<HTMLButtonElement>(".app-action button")].find(button => button.textContent === "Install" || button.getAttribute("aria-label") === "Install: Jcode");
        assert.ok(install && !install.disabled, "Install is offered and enabled");
      });
    } finally { await a.end(); }
  });
}

// A Repair review left open on Connection, then Fix in Connection from a blocked Agent apps panel. An initial, read-only review is
// dismissed, whether its plan is still being read or already shown, so the card can show; a follow-up review, an apply and its
// outcome stay. Settings' Repair opens an initial review.
type Review = "initial-pending" | "initial-settled" | "settings-initial" | "again-unchanged" | "again-new-scope" | "plan-changed"
  | "finish-removal" | "apply-held" | "outcome-full" | "outcome-partial";
const DISMISSED: readonly Review[] = ["initial-pending", "initial-settled", "settings-initial"];

async function reviewOpen(a: Awaited<ReturnType<typeof app>>, review: Review): Promise<void> {
  const click = async (id: string) => { a.node<HTMLButtonElement>(id).click(); await a.advance(1_000); };
  // Start on Connection with a ready Home, a list that Agent apps can still manage, and no review.
  await a.advance(1_000);
  a.unblock();
  if (review === "settings-initial") { await click("view-settings"); await click("settings-repair"); return; }
  if (review === "initial-pending") { a.repair.holdPlan(); await click("settings-repair"); return; }
  await click("settings-repair");
  if (review === "initial-settled") return;
  if (review === "plan-changed") { a.repair.refuseApplyOnce("PLAN_CHANGED"); a.repair.holdPlan(); await click("repair-apply"); return; }
  if (review === "apply-held") { a.repair.holdApply(); await click("repair-apply"); return; }
  if (review === "finish-removal") {
    // A removal that stopped after disconnecting offers its own Repair (repair.ts:128), which opens a follow-up review.
    a.repair.result({ repaired: false, steps: [{ step: "stale-registration", outcome: "fix", space: "team", found: "A registration is left over.", failed: "stopped",
      failureReason: "unfinished", disconnected: true }] });
    await click("repair-apply");
    const finish = [...a.node("repair-steps").querySelectorAll<HTMLButtonElement>("button")][0];
    a.repair.holdPlan(); finish?.click(); await a.advance(1_000); return;
  }
  a.repair.result(review === "outcome-partial" ? partialResult : fullResult);
  await click("repair-apply");
  if (review === "outcome-full" || review === "outcome-partial") return;
  // Repair again from the outcome: the same plan applies once more by itself; a new scope is shown for approval.
  a.repair.result(partialResult);
  a.repair.plans(review === "again-new-scope" ? widerPlan : versionPlan);
  const again = [...a.node("repair-steps").querySelectorAll<HTMLButtonElement>("button")].find(button => /Repair/i.test(button.textContent ?? ""));
  if (review === "again-new-scope") a.repair.holdPlan();
  again?.click(); await a.advance(1_000);
}

for (const review of ["initial-pending", "initial-settled", "settings-initial", "again-unchanged", "again-new-scope", "plan-changed", "finish-removal", "apply-held", "outcome-full", "outcome-partial"] as const) {
  const dismissed = DISMISSED.includes(review);
  test(`a Repair review left open (${review}), then Fix in Connection from a blocked panel: the review ${dismissed ? "is dismissed and the card shows" : "stays, with nothing sent again"}`, async () => {
    const a = await app("older-service");
    try {
      await reviewOpen(a, review);
      const before = { title: a.node("repair-title").textContent, rows: [...a.node("repair-steps").querySelectorAll("li")].map(li => li.textContent), plans: a.repair.planReplies(), applies: a.ops().filter(op => op === "repair-apply").length };
      a.block();
      a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
      a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
      check(`${review}, Fix offered`, a, 0, () => assert.equal(a.node<HTMLButtonElement>("apps-fix-connection").hidden, false));
      const since = a.calls.length;
      a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
      check(`${review} after the press`, a, since, () => {
        assert.equal(a.card().tab, "view-connection");
        assert.equal(a.card().repairOpen, !dismissed, dismissed ? "the initial review is dismissed" : "the review stays");
        if (dismissed) assert.equal(a.card().title, RECOVERY["older-service"].title);
        else assert.deepEqual({ title: a.node("repair-title").textContent, rows: [...a.node("repair-steps").querySelectorAll("li")].map(li => li.textContent) }, { title: before.title, rows: before.rows });
        assert.deepEqual(a.ops(since).filter(op => op === "repair-plan" || op === "repair-apply"), [], "the press plans and applies nothing");
      });
      if (review === "initial-pending") {
        // The superseded plan read answers late: it neither reopens the review nor takes focus.
        await a.repair.releasePlan();
        check("initial-pending, late plan reply", a, since, () => { assert.equal(a.card().repairOpen, false); assert.equal(a.card().focused, "connection-title"); });
      }
      if (review === "apply-held") {
        // The held apply's outcome still arrives, once, with its heading and rows.
        await a.repair.releaseApply();
        // A full result has a heading and no rows (repair.ts resultScreen), and its button goes Home.
        const delivered = { open: a.card().repairOpen, heading: a.node("repair-title").textContent, home: a.node("repair-apply").textContent,
          homeShown: !a.node("repair-apply").hidden, applies: a.ops().filter(op => op === "repair-apply").length };
        // One short line the receipt keeps (it keeps lines starting "  panes"), whether the cell passes or fails.
        console.log(`  panes apply-held delivered outcome: ${JSON.stringify(delivered)}`);
        check("apply-held, outcome delivered", a, since, () => {
          assert.equal(delivered.open, true, "the outcome is on screen");
          // The full result's line is its one fixed step (repair.ts:121, :137).
          assert.equal(delivered.heading, "The background service was restarted on this version.", "the outcome's own line");
          assert.deepEqual({ home: delivered.home, homeShown: delivered.homeShown }, { home: "Home", homeShown: true });
          assert.equal(a.ops(since).filter(op => op === "repair-apply").length, 0, "no second apply");
          assert.equal(delivered.applies, 1, "the held apply, once");
        });
      }
      check(`${review}, counts`, a, 0, () => assert.equal(a.ops().filter(op => op === "repair-apply").length, before.applies, "no apply beyond the review's own"));
    } finally { await a.end(); }
  });
}

// The unknown-owner prompt and a change of reason. Another copy is the reason; Fix in Connection's ownership check can't be read,
// so Home shows the unknown-owner card. A later accepted list that gives another reason retires that prompt, and a second Fix shows
// the new reason's card, with no new ownership check. A list still saying another copy, a failed list and a proved owner keep theirs.
const UNKNOWN_OWNER = "Cotal couldn’t check which copy runs the background service";
const OTHER_OWNER = "Another copy of Cotal runs the background service";
/** Another copy as the list's reason only: the window's startup read proved this copy, so no warning is already shown. */
const listSaysOther = () => app("other-copy-app", "initial", false, "ready", false, "same-installation");
const ownerReads = (a: Awaited<ReturnType<typeof app>>) => a.ops().filter(op => op === "ownership").length;

/** Press Fix with another copy as the reason and an unreadable ownership answer, and see the unknown-owner card. */
async function unknownOwner(a: Awaited<ReturnType<typeof app>>): Promise<void> {
  await a.openApps(false);
  a.service.ownerAnswer("unreadable");
  a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
  check("the unknown-owner prompt", a, 0, () => assert.equal(a.card().title, UNKNOWN_OWNER, "the unreadable check shows the unknown-owner card first"));
}
/** Go to Agent apps, get the next list, and press Fix again if it is offered. */
async function secondFix(a: Awaited<ReturnType<typeof app>>): Promise<void> {
  a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
  a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
  const fix = a.node<HTMLButtonElement>("apps-fix-connection");
  if (!fix.hidden) { fix.click(); await a.advance(1_000); } else { a.node<HTMLButtonElement>("view-connection").click(); await a.advance(1_000); }
}

for (const [to, input] of [["older-service", "older-service"], ["version-conflict", "version-conflict"]] as const) {
  for (const width of [560, 880]) {
    test(`at ${width} px, after the unknown-owner prompt an accepted ${to} list and a second Fix show that reason's card, with no new ownership check`, async () => {
      const a = await listSaysOther();
      try {
        setWidth(a, width);
        await unknownOwner(a);
        const reads = ownerReads(a);
        a.service.listSays(to);
        await secondFix(a);
        check(`unknown → ${to}`, a, 0, () => {
          assert.equal(a.card().title, RECOVERY[input].title, "the new reason's card");
          assert.deepEqual(a.card().recover, { label: "Repair", action: "repair", disabled: false });
          assert.equal(ownerReads(a), reads, "no new ownership check");
          assert.deepEqual(a.ops().filter(op => op === "repair-plan" || MUTATIONS.includes(op)), []);
        });
      } finally { await a.end(); }
    });
  }
}

// Both orders of the ownership answer and the list: the check held while the list answers, and the list held while the check answers.
for (const order of ["inspection-first", "list-first"] as const) {
  for (const says of ["service", "other-copy-app"] as const) {
    test(`held replies, ${order}, the list says ${says === "service" ? "apps can be managed" : "another copy"}: the unknown-owner prompt ${says === "service" ? "goes" : "stays"}`, async () => {
      const a = await listSaysOther();
      try {
        await a.openApps(false);
        a.service.ownerAnswer("unreadable");
        a.service.listSays(says);
        if (order === "inspection-first") {
          a.service.holdList();
          a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(1_000);
          a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
          check(`${order} ${says}, the prompt while the list is pending`, a, 0, () => assert.equal(a.card().title, UNKNOWN_OWNER));
          await a.service.releaseList();
        } else {
          a.service.holdOwner();
          a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
          a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
          a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
          await a.service.releaseOwner();
        }
        a.node<HTMLButtonElement>("view-connection").click(); await a.advance(1_000);
        check(`${order} ${says}`, a, 0, () => {
          if (says === "service") {
            assert.equal(a.card().title, "This computer is connected", "an accepted supported list leaves no unknown-owner prompt");
            assert.equal(a.card().recover, null);
          }
          else assert.equal(a.card().title, UNKNOWN_OWNER, "a list still saying another copy keeps the prompt");
          assert.deepEqual(a.ops().filter(op => op === "repair-plan" || MUTATIONS.includes(op)), []);
        });
      } finally { await a.end(); }
    });
  }
}

test("control: after the unknown-owner prompt, a failed list keeps it", async () => {
  const a = await listSaysOther();
  try {
    await unknownOwner(a);
    a.service.listSays("older-service"); a.service.failList(true);
    a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
    a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
    a.node<HTMLButtonElement>("view-connection").click(); await a.advance(1_000);
    check("failed list", a, 0, () => assert.equal(a.card().title, UNKNOWN_OWNER, "a failed list is no evidence"));
  } finally { await a.end(); }
});

test("control: a proved other owner stays through an accepted change of the list's reason", async () => {
  const a = await app("other-copy-app");
  try {
    await a.openApps(false);
    a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
    check("proved owner", a, 0, () => assert.equal(a.card().title, OTHER_OWNER));
    a.service.listSays("older-service");
    a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
    a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
    a.node<HTMLButtonElement>("view-connection").click(); await a.advance(1_000);
    check("proved owner after the list", a, 0, () => assert.equal(a.card().title, OTHER_OWNER, "a proved owner is not app-specific advice"));
  } finally { await a.end(); }
});

// More orders the app owner named. Each press gives Home an immediate answer and lands somewhere useful.
test("the unknown-owner prompt stays when the person leaves Connection and comes back, with no new check", async () => {
  const a = await listSaysOther();
  try {
    await unknownOwner(a);
    const reads = ownerReads(a);
    a.node<HTMLButtonElement>("view-settings").click(); await a.advance(1_000);
    a.node<HTMLButtonElement>("view-connection").click(); await a.advance(1_000);
    check("left and returned", a, 0, () => {
      assert.equal(a.card().title, UNKNOWN_OWNER, "leaving Connection doesn't clear it");
      assert.deepEqual(a.card().recover, { label: "Repair", action: "repair", disabled: false });
      assert.equal(ownerReads(a), reads, "no new ownership check");
    });
  } finally { await a.end(); }
});

test("an accepted list still saying another copy during the held check keeps the prompt once the check answers unreadable", async () => {
  const a = await listSaysOther();
  try {
    await a.openApps(false);
    a.service.ownerAnswer("unreadable"); a.service.holdOwner();
    a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
    check("held check, immediate feedback", a, 0, () => {
      assert.equal(a.card().tab, "view-connection");
      assert.equal(a.card().focused, "connection-title");
      assert.deepEqual(a.node("connection-view").querySelector<HTMLElement>("[data-action-progress]:not([hidden])")?.textContent, "Checking your connection…");
    });
    a.service.listSays("other-copy-app");
    a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
    a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
    await a.service.releaseOwner();
    a.node<HTMLButtonElement>("view-connection").click(); await a.advance(1_000);
    check("held check, other-copy list", a, 0, () => assert.equal(a.card().title, UNKNOWN_OWNER, "the list is no ownership evidence"));
  } finally { await a.end(); }
});

// Fix pressed while the window's own startup ownership read is still out. Home starts connected with Refresh status hidden and
// that read unanswered; the next accepted list says another copy. The person opens Codex and presses Fix by keyboard while the
// read is held, and only then does it answer. The press reads nothing more and changes nothing.
for (const answer of ["unreadable", "malformed", "another-installation", "same-installation"] as const) {
  for (const width of [560, 880]) {
    test(`at ${width} px, Fix pressed while the startup ownership read is out, which then answers ${answer}`, async () => {
      const a = await app("service", "initial", false, "ready", true);
      try {
        setWidth(a, width);
        await a.advance(1_000);
        check("startup", a, 0, () => {
          assert.equal(a.node("refresh").hidden, true, "Refresh status is hidden on a connected Home");
          assert.equal(ownerReads(a), 1, "the startup read is out");
        });
        a.service.ownerAnswer(answer);
        a.service.listSays("other-copy-app");
        a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
        a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
        a.node("app-list").querySelector<HTMLButtonElement>('[data-app="codex"] .app-open')?.click(); await a.advance(500);
        const since = a.calls.length;
        // Enter on a focused button activates it as a click; the hosted render case presses the key itself.
        const fix = a.node<HTMLButtonElement>("apps-fix-connection");
        fix.focus(); fix.click(); await a.advance(500);
        // Both moments are checked and each failure printed, so one run shows the feedback and the destination.
        let early: unknown;
        try { check(`${answer} ${width}, before the read answers`, a, since, () => {
          assert.equal(a.card().tab, "view-connection");
          assert.equal(a.card().focused, "connection-title");
          assert.equal(a.node("connection-view").querySelector<HTMLElement>("[data-action-progress]:not([hidden])")?.textContent, "Checking your connection…");
        }); } catch (error) { early = error; }
        await a.service.releaseOwner(); await a.advance(1_000);
        check(`${answer} ${width}, after it answers`, a, since, () => {
          if (answer === "another-installation") {
            assert.equal(a.card().title, OTHER_OWNER);
            assert.equal(a.card().recover?.label, "Repair");
          } else if (answer === "same-installation") {
            assert.equal(a.card().title, "This computer is connected");
            assert.equal(a.card().recover, null);
          } else {
            assert.equal(a.card().title, UNKNOWN_OWNER);
            assert.deepEqual(a.card().recover, { label: "Repair", action: "repair", disabled: false });
          }
          assert.equal(ownerReads(a), 1, "one ownership read in all");
          assert.deepEqual(a.ops(since).filter(op => op === "repair-plan" || MUTATIONS.includes(op)), []);
        });
        if (early) throw early;
      } finally { await a.end(); }
    });
  }
}

// A later ownership read decides the unknown-owner prompt, and an older one superseded by it decides nothing. Home starts with this
// copy proved, so the warning is already false; the next accepted list says another copy. Settings' Repair is the reachable way a
// later ordinary read comes (Refresh status is hidden on a connected Home): it reads ownership beside its plan, and Cancel closes it.
const ownerReadsSince = (a: Awaited<ReturnType<typeof app>>, since: number) => a.ops(since).filter(op => op === "ownership").length;
async function promptWithWarningFalse(a: Awaited<ReturnType<typeof app>>): Promise<void> {
  await a.advance(1_000);
  a.service.listSays("other-copy-app");
  a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
  a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
  a.service.ownerAnswer("unreadable");
  a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(1_000);
  check("the prompt, with the warning false", a, 0, () => assert.equal(a.card().title, UNKNOWN_OWNER));
}
/** Open Repair from Settings, let its plan and ownership read answer, then cancel it and see Connection. */
async function settingsRepairThenCancel(a: Awaited<ReturnType<typeof app>>): Promise<void> {
  a.node<HTMLButtonElement>("view-settings").click(); await a.advance(1_000);
  a.node<HTMLButtonElement>("settings-repair").click(); await a.advance(2_000);
  a.node<HTMLButtonElement>("repair-cancel").click(); await a.advance(1_000);
}

for (const answer of ["same-installation", "not-recorded", "another-installation", "unreadable"] as const) {
  test(`after the unknown-owner prompt with the warning already false, a later ordinary read answering ${answer} ${answer === "another-installation" ? "shows the proved owner" : answer === "unreadable" ? "keeps the prompt" : "retires the prompt"}`, async () => {
    const a = await app("service");
    try {
      await promptWithWarningFalse(a);
      a.service.ownerAnswer(answer);
      const since = a.calls.length;
      await settingsRepairThenCancel(a);
      const after = a.calls.length;
      await a.advance(5_000);
      check(`later read ${answer}`, a, since, () => {
        if (answer === "another-installation") { assert.equal(a.card().title, OTHER_OWNER); assert.equal(a.card().recover?.label, "Repair"); }
        else if (answer === "unreadable") { assert.equal(a.card().title, UNKNOWN_OWNER); assert.deepEqual(a.card().recover, { label: "Repair", action: "repair", disabled: false }); }
        else { assert.notEqual(a.card().title, UNKNOWN_OWNER, "a valid answer retires the prompt"); assert.equal(a.card().title, "This computer is connected"); }
        assert.deepEqual([ownerReadsSince(a, since), a.ops(since).filter(op => op === "repair-plan").length], [1, 1], "Repair's one read and one plan");
        assert.deepEqual(a.ops(after).filter(op => op === "ownership" || op === "repair-plan" || MUTATIONS.includes(op)), [], "nothing read, set up or planned because of the answer");
        assert.deepEqual(a.ops(since).filter(op => MUTATIONS.includes(op)), []);
      });
    } finally { await a.end(); }
  });
}

// A read Fix waits on, superseded by a newer one: the startup read still out at the press, or Fix's own check after the startup read
// answered. The newer read is Settings' Repair, opened and cancelled. Home must follow the newer answer as soon as it comes, not when
// the stale request returns, and keep it after.
type Origin = "startup" | "inspection";
async function heldFix(origin: Origin) {
  const a = await app("service", "initial", false, "ready", origin === "startup");
  await a.advance(1_000);
  a.service.listSays("other-copy-app");
  a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
  a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
  if (origin === "inspection") a.service.holdOwner();
  const since = a.calls.length;
  a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(500);
  return { a, since, reads: origin === "startup" ? 2 : 3 };
}
const progressLine = (a: Awaited<ReturnType<typeof app>>) => a.node("connection-view").querySelector<HTMLElement>("[data-action-progress]:not([hidden])")?.textContent;
/** Where a current answer leaves Connection. */
function expectDestination(a: Awaited<ReturnType<typeof app>>, answer: OwnerAnswer): void {
  if (answer === "another-installation") { assert.equal(a.card().title, OTHER_OWNER); assert.equal(a.card().recover?.label, "Repair"); }
  else if (answer === "same-installation" || answer === "not-recorded") { assert.equal(a.card().title, "This computer is connected"); assert.equal(a.card().recover, null); }
  else { assert.equal(a.card().title, UNKNOWN_OWNER); assert.deepEqual(a.card().recover, { label: "Repair", action: "repair", disabled: false }); }
}
/** Run each check, print every failure, and fail with the first. */
function checks(a: Awaited<ReturnType<typeof app>>, since: number, ...steps: [string, () => void][]): void {
  let first: unknown;
  for (const [label, assertion] of steps) { try { check(label, a, since, assertion); } catch (error) { first ??= error; } }
  if (first) throw first;
}
const staleAnswer = { "same-installation": "another-installation", "another-installation": "same-installation", "malformed": "same-installation", "unreadable": "another-installation" } as const;

for (const origin of ["startup", "inspection"] as const) {
  for (const answer of ["same-installation", "another-installation", "malformed", "unreadable"] as const) {
    test(`Fix waiting on the ${origin === "startup" ? "startup read" : "its own check"}, a newer read answering ${answer} decides at once, and the stale reply changes nothing`, async () => {
      const { a, since, reads } = await heldFix(origin);
      try {
        a.service.ownerAnswer(answer); a.service.holdOwner(false);
        await settingsRepairThenCancel(a);
        const before = (): [string, () => void][] => [
          [`${origin} ${answer}, newer answered: no progress`, () => assert.equal(progressLine(a), undefined, "no Checking your connection… once the newer read answered")],
          [`${origin} ${answer}, newer answered: destination`, () => expectDestination(a, answer)],
          [`${origin} ${answer}, newer answered: reads`, () => { assert.equal(ownerReads(a), reads); assert.deepEqual(a.ops(since).filter(op => MUTATIONS.includes(op)), []); }],
        ];
        let early: unknown;
        try { checks(a, since, ...before()); } catch (error) { early = error; }
        a.service.ownerAnswer(staleAnswer[answer]);
        await a.service.releaseOwner(); await a.advance(2_000);
        checks(a, since,
          [`${origin} ${answer}, stale released: no progress`, () => assert.equal(progressLine(a), undefined)],
          [`${origin} ${answer}, stale released: destination`, () => expectDestination(a, answer)],
          [`${origin} ${answer}, stale released: reads`, () => {
            assert.equal(ownerReads(a), reads, "no read beyond the stale one and Repair's");
            assert.equal(a.ops(since).filter(op => op === "repair-plan").length, 1, "Repair's one plan");
            assert.deepEqual(a.ops(since).filter(op => MUTATIONS.includes(op)), []);
          }]);
        if (early) throw early;
      } finally { await a.end(); }
    });
  }
  test(`Fix waiting on the ${origin === "startup" ? "startup read" : "its own check"}: the stale reply first, then a newer read answering unreadable, ends on the unknown-owner card`, async () => {
    const { a, since, reads } = await heldFix(origin);
    try {
      // Repair's read starts and is held too; the stale read answers first, then Repair's answers unreadable.
      a.service.holdOwner();
      a.node<HTMLButtonElement>("view-settings").click(); await a.advance(1_000);
      a.node<HTMLButtonElement>("settings-repair").click(); await a.advance(1_000);
      a.service.ownerAnswer("same-installation");
      await a.service.releaseOldestOwner();
      a.service.ownerAnswer("unreadable");
      await a.service.releaseOwner(); await a.advance(1_000);
      a.node<HTMLButtonElement>("repair-cancel").click(); await a.advance(2_000);
      checks(a, since,
        [`${origin} stale first: no progress`, () => assert.equal(progressLine(a), undefined)],
        [`${origin} stale first: destination`, () => expectDestination(a, "unreadable")],
        [`${origin} stale first: reads`, () => { assert.equal(ownerReads(a), reads); assert.deepEqual(a.ops(since).filter(op => MUTATIONS.includes(op)), []); }]);
    } finally { await a.end(); }
  });
}

test("the startup read's own follow-up is the same whether or not Fix waited on it", async () => {
  const after: string[][] = [];
  for (const press of [false, true]) {
    const a = await app("service", "initial", false, "ready", true);
    try {
      await a.advance(1_000);
      a.service.listSays("other-copy-app");
      a.node<HTMLButtonElement>("view-apps").click(); await a.advance(1_000);
      a.node<HTMLButtonElement>("apps-refresh").click(); await a.advance(2_000);
      if (press) { a.node<HTMLButtonElement>("apps-fix-connection").click(); await a.advance(500); }
      a.service.ownerAnswer("same-installation");
      const since = a.calls.length;
      await a.service.releaseOwner(); await a.advance(5_000);
      after.push(a.ops(since).filter(op => op === "ownership" || op === "repair-plan" || op === "agent-apps" || MUTATIONS.includes(op)));
    } finally { await a.end(); }
  }
  assert.deepEqual(after[1], after[0], "the press adds no read, plan or change to what the startup read's answer starts");
});
