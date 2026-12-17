import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AppUpdateReceipt } from "../src/app-update";
import { COTAL_CLOUD_IDP, type Frame, type Request } from "../src/model.ts";

// After an update, this copy's older background service refuses the window's own setup because an agent started (SEATS_ACTIVE).
// The window waits 600000 ms before it tries again. During that wait no attempt runs, so neither pane may say it is restarting.
// The built renderer runs as it ships; only the native boundary and the clock are simulated.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const bundle = build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } }).then(output => {
  assert.ok(!Array.isArray(output) && "output" in output);
  const entry = output.output.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry && "code" in entry); return entry.code;
});

const APP = "0.205.1", OLDER = "0.205.0";
const CHECKING = "Checking the background service…";
const COOLDOWN = 600_000;
const receipt = { schema: 1, from: OLDER, target: APP, phase: "installed", reopen: true, relaunchPending: true, reason: null } as unknown as AppUpdateReceipt;
const manager = { space: "team", state: "answering", instanceId: "m1", hostingIntent: true, connectors: [{ agent: "claude", state: "available" }] };
const account = { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] };
const runningWriter = [{ space: "team", state: "read", agents: [{ name: "writer", lifecycleUid: "lc-writer", application: "codex", cwd: "/Users/test/work", startedAt: "2026-12-12T10:00:00.000Z", state: "running" }] }];

/** What the service reports after the refusal: no agent (the race ended), an agent still running, an agent that runs for a
 *  while and then stops, an agent list it cannot read, or a failed restart. */
/** "deferred": the agent list cannot be read through the first gate and is idle from 601000 ms after the refusal, so the
 *  first retry lands at 601000 ms, not 600000. */
type After = "idle" | "running" | "active-then-idle" | "unreadable" | "deferred" | "failed";
const DEFERRED_UNTIL = 601_000;
/** How long the agent that won the race keeps running in the active-then-idle case. */
const ACTIVE_FOR = 300_000;

/** `holdSetup`: the window's setup waits until the cell releases it. `holdStatusFromMs`: from that many ms after the
 *  refusal, every status read waits until the cell releases it. */
async function app(after: After, stuck = false, refuseFirst = true, holdSetup = false, holdStatusFromMs?: number) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window, doc = win.document as Document;
  const calls: Request[] = [];
  let now = Date.now(), nextTimer = 0;
  const startedAt = now;
  const timers = new Map<number, { at: number; set: number; every?: number; fn: (...args: unknown[]) => void; args: unknown[] }>();
  win.Date.now = () => now;
  win.setTimeout = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => { timers.set(++nextTimer, { at: now + Number(ms), set: now, fn, args }); return nextTimer; };
  win.setInterval = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => { timers.set(++nextTimer, { at: now + Number(ms), set: now, every: Math.max(1, Number(ms)), fn, args }); return nextTimer; };
  win.clearTimeout = win.clearInterval = (id: number) => { timers.delete(id); };
  /** Run every timer due up to `until`, in order, then stop the clock exactly there. */
  const runTo = async (until: number) => {
    const start = now, byDelay = new Map<number, number>();
    for (let fired = 0; ; fired++) {
      if (fired >= 20000) {
        const top = [...byDelay].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([delay, n]) => `${n}x every ${delay} ms`).join(", ");
        throw new Error(`the window's timers fired 20000 times between ${start - startedAt} ms and ${now - startedAt} ms: ${top}`);
      }
      const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
      if (!due) break;
      const [id, timer] = due;
      const delay = timer.every ?? timer.at - timer.set;
      byDelay.set(delay, (byDelay.get(delay) ?? 0) + 1);
      now = Math.max(now, timer.at);
      if (timer.every) timer.at = now + timer.every; else timers.delete(id);
      timer.fn(...timer.args);
      await settle();
    }
    now = until;
  };
  Object.defineProperty(win.navigator, "clipboard", { value: { writeText: async () => {} } });
  win.HTMLImageElement.prototype.decode = async () => {};
  // jsdom has no matchMedia; the agent list asks it before removing the row of an agent that stopped (agents.ts:107).
  win.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  let refusedAt: number | undefined;
  /** A setup that goes through restarts the service onto the app's version, as the daemon's idle restart does, unless the
   *  cell asks for a service that answers the setup but stays on its older version. */
  let restarted = false;
  /** Set while a held setup waits for its answer. */
  let setupHeld: (() => void) | undefined;
  /** The last status reply the window was given, for the failure line. */
  let lastSent: { atMs: number; version: string; agents: number } | undefined;
  const setupsAt: number[] = [];
  let statusReleased = false, statusHeld = 0;
  const statusWaiters: (() => void)[] = [];
  /** When each status read was answered, so a cell can name the read an attempt followed. */
  const statusAt: number[] = [];
  const callbacks = new Map<number, (frame: unknown) => void>(); let next = 0;
  const ok = (result: Record<string, unknown>): Frame => ({ v: 1, event: "result", ok: true, result });
  const status = () => ({
    state: "ready", version: restarted ? APP : OLDER, managers: [manager], account,
    agents: refusedAt === undefined ? []
      : after === "running" || after === "active-then-idle" && now < refusedAt + ACTIVE_FOR ? runningWriter
      : after === "unreadable" || after === "deferred" && now < refusedAt + DEFERRED_UNTIL ? [{ space: "team", state: "unreadable" }] : [],
    ...(refusedAt !== undefined && after === "failed" ? { generation: { installed: APP, running: OLDER, waiting: "x", reason: "the replacement was refused" } } : {}),
  });
  win.isTauri = true;
  win.__TAURI_INTERNALS__ = {
    transformCallback(fn: (frame: unknown) => void) { callbacks.set(++next, fn); return next; }, unregisterCallback() {},
    async invoke(cmd: string, args: { request?: Request & { ownership?: boolean } } = {}) {
      if (cmd === "plugin:event|listen") return ++next;
      if (cmd === "desktop_presence") return { loginEnabled: false, relocationOffer: false, pinOffer: false, pinMessage: "" };
      if (cmd === "take_command_line_note") return false;
      if (cmd === "app_update_check" || cmd === "app_update_apply") return { phase: "unconfigured" };
      if (cmd === "app_update_receipt") return receipt;
      if (cmd === "app_update_service_record") return null;
      if (cmd === "app_platform") return "darwin";
      if (cmd !== "daemon_request") return null;
      const r = args.request!; calls.push(r);
      if (r.op === "about" && r.ownership) return ok({ ownership: { state: "same-installation" } });
      if (r.op === "about") return ok({ version: APP, machine: "My computer", platform: "darwin", arch: "arm64", memoryBytes: 36 * 1024 ** 3 });
      if (r.op === "command-line") return ok({ launchers: [] });
      if (r.op === "update-policy") return ok({ auto: true, notify: true });
      if (r.op === "update-latest") return ok({ version: APP, checkedAt: now });
      if (r.op === "name") return ok({ computer: "My computer" });
      if (r.op === "spaces") return ok({ signedInProviders: [COTAL_CLOUD_IDP], spaces: [{ space: "team", label: "My team", mode: "user", idp: COTAL_CLOUD_IDP, catalogId: "sp_team", kind: "team", role: "owner" }] });
      if (r.op === "agent-apps") return ok({ apps: [], management: "service" });
      if (r.op === "status") {
        if (holdStatusFromMs !== undefined && refusedAt !== undefined && now - refusedAt >= holdStatusFromMs && !statusReleased) {
          statusHeld++; await new Promise<void>(resolve => statusWaiters.push(resolve));
        }
        statusAt.push(now); const sent = status(); lastSent = { atMs: now - (refusedAt ?? 0), version: sent.version, agents: sent.agents.length }; return ok(sent); }
      if (r.op === "status-watch") {
        const native = { code: "VERSION_MISMATCH", detail: { watchMode: "version-mismatch", appVersion: APP, daemonVersion: OLDER } };
        return { v: 1, event: "result", ok: false, error: { code: "VERSION_MISMATCH", message: "The running daemon and this app have different versions. Update them together before making changes.", native }, result: { status: status() } } satisfies Frame;
      }
      if (r.op === "setup") {
        setupsAt.push(now);
        // The first attempt races an agent that started; the agent has stopped again by the next read.
        if (refusedAt === undefined && !refuseFirst) refusedAt = now;
        else if (refusedAt === undefined) { refusedAt = now; return { v: 1, event: "result", ok: false, error: { code: "LIFECYCLE_BLOCKED", message: "An agent started on this computer.", native: { code: "SEATS_ACTIVE" } } } satisfies Frame; }
        if (holdSetup) await new Promise<void>(resolve => { setupHeld = resolve; });
        restarted = !stuck;
        return ok({ launchReady: true, manager });
      }
      return { v: 1, event: "result", ok: false, error: { code: "UNKNOWN_OP", message: "not simulated" } } satisfies Frame;
    },
  };
  win.eval(await bundle); await settle();
  // Every click that reaches Connect, captured before the window's own handler, with the setups counted at that moment.
  const connectClicks: { atMs: number; setups: number }[] = [];
  doc.addEventListener("click", event => {
    if ((event.target as HTMLElement | null)?.id === "connect") connectClicks.push({ atMs: now - (refusedAt ?? 0), setups: setupsAt.length });
  }, true);
  const text = (id: string) => doc.getElementById(id)?.textContent ?? "";
  const panes = () => ({ home: text(doc.getElementById("applied-update")!.hidden ? "connection-description" : "applied-update"), settings: text("settings-update-summary") });
  const count = (op: string) => calls.filter(call => call.op === op).length;
  /** Run to `until`, then on to the next status read the window makes and let it settle, so what is sampled comes from a read
   *  newer than `until`. Returns the instant of that read. */
  const readAfter = async (until: number): Promise<number> => {
    await runTo(until);
    const reads = count("status");
    for (let step = 0; count("status") === reads; step++) {
      assert.ok(step < 200, `no status read within ${step * 1000} ms after ${until - startedAt} ms`);
      await runTo(now + 1000);
    }
    await settle();
    return now;
  };
  /** What decides whether the window's own setup can go: Connect's disabled state, Home's title, and the selected tab. */
  // What the window shows of each condition that disables Connect (main.ts:1336-1337): busy disables Sign in too, the
  // selected space is the select's value, Connect's label names a pending check, and a connected space opens its panel.
  const gate = () => ({ connectClicks: connectClicks.slice(-5), lastStatus: lastSent,
    notice: { text: text("notice"), error: doc.getElementById("notice")?.classList.contains("error") ?? false }, detail: text("refusal-detail").slice(0, 200),
    connectDisabled: (doc.getElementById("connect") as HTMLButtonElement | null)?.disabled, title: text("connection-title"),
    home: doc.getElementById("view-connection")?.getAttribute("aria-selected"), busy: (doc.getElementById("login") as HTMLButtonElement | null)?.disabled,
    space: (doc.getElementById("space") as HTMLSelectElement | null)?.value, connectLabel: text("connect"),
    connectedPanel: !(doc.getElementById("connected-panel")?.hidden ?? true), spaceRows: [...doc.querySelectorAll("#connected-spaces [data-space]")].map(row => (row as HTMLElement).dataset.space) });
  const releaseSetup = async () => { setupHeld?.(); setupHeld = undefined; await settle(); };
  const releaseStatus = async () => { statusReleased = true; for (const resolve of statusWaiters.splice(0)) resolve(); await settle(); };
  return { dom, panes, gate, runTo, readAfter, refused: () => refusedAt, setupsAt, statusAt, now: () => now, count, releaseSetup, releaseStatus, statusHeld: () => statusHeld };
}

/** Prints what a cell compares, so a run shows it whether the cell passes or fails. */
function shown<T>(label: string, value: T): T {
  console.log(`  ${label}: ${JSON.stringify(value)}`);
  return value;
}

/** A run's receipt keeps printed lines but not assertion messages: print the failure and the counts, then fail as before. */
function failed(a: Awaited<ReturnType<typeof app>>, error: unknown): never {
  const at = a.refused();
  // One line: the run's receipt keeps a line that starts with FAILED and drops the ones after it.
  console.log(`  FAILED: ${error instanceof Error ? error.message.split("\n")[0] : String(error)} ${JSON.stringify({ setups: a.count("setup"), statusReads: a.count("status"), setupsAtMs: a.setupsAt.map(time => time - (at ?? 0)), clockMs: a.now() - (at ?? 0), gate: a.gate(), panes: a.panes() }).slice(0, 1200)}`);
  throw error;
}

/** Launch, let the first automatic setup be refused with SEATS_ACTIVE, and return the instant it was refused. */
async function refusedOnce(a: Awaited<ReturnType<typeof app>>): Promise<number> {
  await a.runTo(a.now() + 130_000);
  const at = a.refused();
  assert.ok(at !== undefined, `the window's own setup was refused once; setups at ${JSON.stringify(a.setupsAt)}`);
  return at;
}

test("during the idle cooldown after a SEATS_ACTIVE refusal, both panes say the service is being checked, not restarted", async () => {
  const a = await app("idle");
  try {
    const at = await refusedOnce(a);
    await a.runTo(at + COOLDOWN - 61_000);
    shown("status read sampled at, ms after the refusal", (await a.readAfter(a.now())) - at);
    await a.runTo(at + COOLDOWN - 1);
    const panes = shown("panes at 599999 ms", a.panes());
    assert.equal(shown("setups before the cooldown ends", a.count("setup")), 1, "no retry before the cooldown ends, though idle");
    assert.equal(panes.home, CHECKING, "Home");
    assert.equal(panes.settings, CHECKING, "Settings");
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: the retry waits the whole cooldown and then goes once, for a confirmed idle service", async () => {
  const a = await app("idle");
  try {
    const at = await refusedOnce(a);
    await a.runTo(at + COOLDOWN - 1);
    assert.equal(shown("setups at 599999 ms", a.count("setup")), 1);
    shown("status read at or after 600000 ms, ms after the refusal", (await a.readAfter(at + COOLDOWN)) - at);
    const retries = a.setupsAt.slice(1).map(time => time - at);
    shown("retries after the refusal, in ms", retries);
    assert.equal(retries.length, 1, "one retry");
    assert.ok(retries[0]! >= COOLDOWN, "not before 600000 ms");
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: with an agent running during the cooldown, the panes keep the running-agents text and no retry goes", async () => {
  const a = await app("running");
  try {
    const at = await refusedOnce(a);
    shown("status read at or after 600000 ms, ms after the refusal", (await a.readAfter(at + COOLDOWN)) - at);
    const panes = shown("panes with an agent running", a.panes());
    assert.notEqual(panes.home, CHECKING);
    assert.notEqual(panes.settings, CHECKING);
    assert.equal(a.count("setup"), 1, "no retry while an agent runs");
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: a legacy refusal reason during cooldown cannot establish a failed restart", async () => {
  const a = await app("failed");
  try {
    const at = await refusedOnce(a);
    await a.runTo(at + 120_000);
    const panes = shown("panes after a failed restart", a.panes());
    assert.equal(panes.home, "Cotal couldn't confirm the new version is running.");
    assert.notEqual(panes.settings, CHECKING);
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

// The boundary as measured in the app: the race, an agent active for a while, then idle until the cooldown ends.
test("an agent that runs and then stops during the cooldown: at 599999 ms both panes say the service is being checked and no retry has gone", async () => {
  const a = await app("active-then-idle");
  try {
    const at = await refusedOnce(a);
    await a.runTo(at + ACTIVE_FOR - 61_000);
    shown("panes while the agent runs (sample near 300000 ms)", { readAtMs: (await a.readAfter(a.now())) - at, ...a.panes() });
    await a.runTo(at + COOLDOWN - 61_000);
    shown("status read sampled at, ms after the refusal", (await a.readAfter(a.now())) - at);
    await a.runTo(at + COOLDOWN - 1);
    const panes = shown("panes at 599999 ms after the agent stopped", a.panes());
    assert.equal(shown("setups at 599999 ms", a.count("setup")), 1, "one refused setup and no retry");
    assert.equal(panes.home, CHECKING, "Home");
    assert.equal(panes.settings, CHECKING, "Settings");
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: an agent that runs and then stops during the cooldown: the retry goes once, at or after 600000 ms", async () => {
  const a = await app("active-then-idle");
  try {
    const at = await refusedOnce(a);
    shown("status read at or after 600000 ms, ms after the refusal", (await a.readAfter(at + COOLDOWN)) - at);
    const retries = shown("retries after the refusal, in ms", a.setupsAt.slice(1).map(time => time - at));
    assert.equal(retries.length, 1, "one retry");
    assert.ok(retries[0]! >= COOLDOWN, "not before 600000 ms");
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: with an agent list that cannot be read, no retry goes after the cooldown", async () => {
  const a = await app("unreadable");
  try {
    const at = await refusedOnce(a);
    shown("status read at or after 600000 ms, ms after the refusal", (await a.readAfter(at + COOLDOWN)) - at);
    shown("panes with an unreadable agent list", a.panes());
    assert.equal(shown("setups after the cooldown", a.count("setup")), 1, "no retry while the agent list cannot be read");
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

// A service that answers the retry but stays on its older version. Past the gate nothing holds the next attempt back:
// the success clears the window's "service is older" flag and the next older status sets it again, so the poll retries.
test("after the cooldown, a service that answers setup but stays older gets one retry, not one per poll", async () => {
  const a = await app("idle", true);
  try {
    const at = await refusedOnce(a);
    await a.readAfter(at + COOLDOWN);
    await a.runTo(at + COOLDOWN + 300_000);
    const retries = shown("retries in the 300000 ms after the gate opens, ms after the refusal", a.setupsAt.slice(1).map(time => time - at));
    assert.equal(retries.length, 1, "one retry");
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

// The next boundary for a service that answers setup but stays older: attempts stay COOLDOWN apart, counted from the
// previous attempt that actually went (not from the refusal, and never slid later by the polls in between). In the
// deferred case the first retry lands at 601000 ms, so the next cannot go before 1201000 ms.
for (const after of ["idle", "deferred"] as const) {
  test(`a service that stays older (${after}) gets no attempt within ${COOLDOWN} ms of the previous one that went`, async () => {
    const a = await app(after, true);
    try {
      const at = await refusedOnce(a);
      await a.readAfter(at + (after === "deferred" ? DEFERRED_UNTIL : COOLDOWN));
      const first = a.setupsAt.slice(1).map(time => time - at)[0];
      assert.ok(first !== undefined, "the first retry went");
      await a.runTo(at + first + COOLDOWN - 1);
      const offsets = shown(`setup offsets up to ${COOLDOWN - 1} ms after the first retry, ms after the refusal`, a.setupsAt.map(time => time - at));
      assert.equal(offsets.filter(offset => offset > 0).length, 1, "only the first retry");
    } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
  });

  test(`a service that stays older (${after}) gets its next attempt ${COOLDOWN} ms or more after the previous one, after a settled read`, async () => {
    const a = await app(after, true);
    try {
      const at = await refusedOnce(a);
      await a.readAfter(at + (after === "deferred" ? DEFERRED_UNTIL : COOLDOWN));
      const first = a.setupsAt.slice(1).map(time => time - at)[0]!;
      await a.runTo(at + first + COOLDOWN - 1);
      const read = await a.readAfter(at + first + COOLDOWN);
      const offsets = shown("setup offsets after the next gate's read", { firstMs: first, readAtMs: read - at, offsets: a.setupsAt.map(time => time - at) });
      const next = offsets.offsets.filter(offset => offset > first);
      assert.equal(next.length, 1, "one attempt at the next gate");
      assert.ok(next[0]! >= first + COOLDOWN, "not before the previous attempt plus the cooldown");
      // readAfter returns the first read after the boundary it ran to, which can be the read after the one that sent the
      // attempt; what matters is that a status read at or after the boundary came first.
      const readsBefore = a.statusAt.map(time => time - at).filter(time => time >= first + COOLDOWN && time <= next[0]!);
      assert.ok(shown("status reads from the boundary to the attempt, ms after the refusal", readsBefore).length > 0, "it follows a settled read at or after the boundary, not the clock alone");
    } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
  });
}

// The same repeat with no SEATS_ACTIVE refusal at all: an idle older service whose first setup succeeds but stays older.
// Only fixing the retries after a refusal would miss this.
test("an idle older service whose first setup succeeds but stays older gets no second attempt within the next 600000 ms", async () => {
  const a = await app("idle", true, false);
  try {
    await a.runTo(a.now() + 130_000);
    const first = a.refused();
    assert.ok(first !== undefined, `the window's first setup went; setups at ${JSON.stringify(a.setupsAt)}`);
    await a.runTo(first + COOLDOWN - 1);
    const offsets = shown("setup offsets after the first, successful setup, ms", a.setupsAt.map(time => time - first));
    assert.equal(offsets.length, 1, "no attempt within 600000 ms of the one that went");
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

test("control: an idle older service whose first setup advances it gets exactly one setup", async () => {
  const a = await app("idle", false, false);
  try {
    await a.runTo(a.now() + 130_000);
    const first = a.refused();
    assert.ok(first !== undefined, "the window's first setup went");
    await a.runTo(first + COOLDOWN + 61_000);
    assert.equal(shown("setups when the service advances", a.count("setup")), 1);
  } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
});

// The second wait: the window's own setup was accepted, but a later check still finds the older, idle service. The gate
// holds the next attempt for the interval, so the panes say the service is being checked. The count comes first, so a
// repeat request fails as a count, not as wording.
for (const refuseFirst of [false, true]) {
  test(`after an accepted setup ${refuseFirst ? "that followed a SEATS_ACTIVE refusal" : "with no refusal"}, a service still older and idle: both panes say it is being checked, with one attempt`, async () => {
    const a = await app("idle", true, refuseFirst);
    try {
      let accepted: number;
      if (refuseFirst) {
        const at = await refusedOnce(a);
        await a.readAfter(at + COOLDOWN);
        accepted = a.setupsAt[1]!;
        assert.ok(accepted !== undefined, "the retry went and was accepted");
      } else {
        await a.runTo(a.now() + 130_000);
        accepted = a.refused()!;
        assert.ok(accepted !== undefined, "the window's first setup went and was accepted");
      }
      const before = a.count("setup");
      // Each sample is a settled status read strictly inside the interval. The clock never runs backwards, so the first offset
      // must lie past where the setup left it (the no-refusal path is already 130000 ms on), and the last leaves room for the
      // read that follows it to land before the boundary, where the next attempt is due.
      for (const offset of [140_000, 300_000, COOLDOWN - 5_000]) {
        assert.ok(accepted + offset > a.now(), `the sample at ${offset} ms is still ahead of the clock (${a.now() - accepted} ms)`);
        await a.runTo(accepted + offset);
        const read = (await a.readAfter(a.now())) - accepted;
        assert.ok(read >= offset && read < COOLDOWN, `the read at ${read} ms lies inside the interval, from ${offset} ms and before ${COOLDOWN} ms`);
        assert.equal(shown(`setups at ${read} ms after the accepted setup`, a.count("setup")), before, "no further attempt within the interval");
        const panes = shown(`panes at ${read} ms after the accepted setup`, a.panes());
        assert.equal(panes.home, CHECKING, "Home");
        assert.equal(panes.settings, CHECKING, "Settings");
      }
    } catch (error) { failed(a, error); } finally { a.dom.window.close(); }
  });
}

test("control: while the window's own setup is still in progress, neither pane says the service is being checked", async () => {
  const a = await app("idle", true, false, true);
  try {
    await a.runTo(a.now() + 130_000);
    assert.equal(a.count("setup"), 1, "the setup went and is held");
    await a.runTo(a.now() + 61_000);
    const panes = shown("panes while the setup is held", a.panes());
    assert.notEqual(panes.home, CHECKING, "the checking line is for the waits, not for a setup in progress");
    assert.notEqual(panes.settings, CHECKING);
  } catch (error) { failed(a, error); } finally { await a.releaseSetup(); a.dom.window.close(); }
});

// The interval opens on the clock, but the attempt still waits for a settled status read: with every status reply held from
// the boundary on, nothing goes until the held reply is answered, and then one attempt goes.
test("control: with the status reply held past the boundary, no attempt goes until that reply is answered", async () => {
  const a = await app("idle", true, true, false, COOLDOWN);
  try {
    const at = await refusedOnce(a);
    await a.runTo(at + COOLDOWN + 30_000);
    assert.ok(shown("status reads held from the boundary", a.statusHeld()) > 0, "a status read reached the held reply");
    assert.equal(shown("setups while the reply is held, 30000 ms past the boundary", a.count("setup")), 1, "only the refused setup");
    await a.releaseStatus();
    await a.readAfter(a.now());
    const retries = shown("retries after the reply was answered, ms after the refusal", a.setupsAt.slice(1).map(time => time - at));
    assert.equal(retries.length, 1, "one attempt once the reply is answered");
    assert.ok(retries[0]! >= COOLDOWN + 30_000, "not before the held reply was answered");
  } catch (error) { failed(a, error); } finally { await a.releaseStatus(); a.dom.window.close(); }
});
