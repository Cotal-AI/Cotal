import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AppUpdateReceipt } from "../src/app-update";
import { COTAL_CLOUD_IDP, type Frame, type Request } from "../src/model.ts";

// After an update, an older background service that another installed copy owns. The built renderer runs as it
// ships; only the native boundary and the clock are simulated, so every setup counted is one the window sent by itself.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const bundle = build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } }).then(output => {
  assert.ok(!Array.isArray(output) && "output" in output);
  const entry = output.output.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry && "code" in entry); return entry.code;
});

const APP = "0.156.0", OLDER = "0.155.0";
const receipt: AppUpdateReceipt = { schema: 1, from: OLDER, target: APP, phase: "installed", reopen: true };
const manager = { space: "team", state: "answering", instanceId: "m1", hostingIntent: true, connectors: [{ agent: "claude", state: "available" }] };
const running = [{ space: "team", state: "read", agents: [{ name: "writer", lifecycleUid: "lc-writer", application: "codex", cwd: "/Users/test/work", startedAt: "2026-12-12T10:00:00.000Z", state: "running" }] }];
const unreadable = [{ space: "team", state: "unreadable" }];
const takeoverPlan = { digest: "e".repeat(64), steps: [
  { step: "service-owner", outcome: "fix", consent: "takeover", owner: { kind: "cli" }, found: "A command-line install of Cotal runs the background service.", change: "Use this app for the background service." },
  { step: "service-running", outcome: "ok", found: "Checked after the service is set up." },
] };

type Answer = "same-installation" | "another-installation" | "fail";
interface Fixture {
  /** Who owns the service: another installed copy (a command-line install), or this one. */
  otherOwner: boolean;
  /** What setup answers: refused as another installation, confirmed with the older service left running, advanced to
   *  the app's version, or refused while another copy owns the service and advanced once this copy does. */
  setup: "refused" | "older-left-running" | "advances" | "by-owner" | "seats-active";
  /** The refused watch's shape: the stub's UNKNOWN_OP form, or bin/daemon/desktop.ts:738-756. */
  watch: "refused-unknown-op" | "version-mismatch";
  version?: string;
  agents?: unknown[];
  /** The ownership reads' answers in order; the last one repeats. Defaults to the owner's answer. */
  ownership?: Answer[];
  /** Hold the first ownership read open until the cell releases it. */
  holdFirstOwnership?: boolean;
  /** Hold the first setup open until the cell releases it. */
  holdSetup?: boolean;
}

async function app(f: Fixture) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window, doc = win.document as Document;
  const calls: Request[] = [];
  /** Each ownership answer as it is returned, and each setup as it is received, in order. */
  const log: string[] = [];
  let version = f.version ?? OLDER;
  const owner = { other: f.otherOwner, answers: [...(f.ownership ?? [f.otherOwner ? "another-installation" : "same-installation"])] as Answer[] };
  let ownershipGate: (() => void) | undefined, setupGate: (() => void) | undefined;
  let ownershipHeld = false, setupHeld = false;
  // One clock for Date.now and every timer the window sets, so 6.5 s pass in order and nothing else moves time.
  let now = Date.now(), nextTimer = 0;
  const timers = new Map<number, { at: number; every?: number; fn: (...args: unknown[]) => void; args: unknown[] }>();
  win.Date.now = () => now;
  win.setTimeout = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => { timers.set(++nextTimer, { at: now + Number(ms), fn, args }); return nextTimer; };
  win.setInterval = (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => { timers.set(++nextTimer, { at: now + Number(ms), every: Math.max(1, Number(ms)), fn, args }); return nextTimer; };
  win.clearTimeout = win.clearInterval = (id: number) => { timers.delete(id); };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (let fired = 0; ; fired++) {
      assert.ok(fired < 5000, "the window's timers keep firing at the same instant");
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
  const callbacks = new Map<number, (frame: unknown) => void>(); let next = 0;
  const ok = (result: Record<string, unknown>): Frame => ({ v: 1, event: "result", ok: true, result });
  const status = () => ({
    state: "ready", version, managers: [manager], agents: f.agents ?? [],
    account: { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] },
    ...(owner.other ? { recovery: { reason: "another-installation", owner: { kind: "cli" } } } : {}),
  });
  win.isTauri = true;
  win.__TAURI_INTERNALS__ = {
    transformCallback(fn: (frame: unknown) => void) { callbacks.set(++next, fn); return next; }, unregisterCallback() {},
    async invoke(cmd: string, args: { request?: Request & { ownership?: boolean }; onEvent?: { id: number } } = {}) {
      if (cmd === "plugin:event|listen") return ++next;
      if (cmd === "desktop_presence") return { loginEnabled: false, relocationOffer: false, pinOffer: false, pinMessage: "" };
      if (cmd === "take_command_line_note") return false;
      if (cmd === "app_update_check" || cmd === "app_update_apply") return { phase: "unconfigured" };
      if (cmd === "app_update_receipt") return receipt;
      if (cmd === "app_platform") return "darwin";
      if (cmd !== "daemon_request") return null;
      const r = args.request!; calls.push(r);
      if (r.op === "about" && r.ownership) {
        if (f.holdFirstOwnership && !ownershipHeld) { ownershipHeld = true; await new Promise<void>(resolve => { ownershipGate = resolve; }); }
        const answer = owner.answers.length > 1 ? owner.answers.shift()! : owner.answers[0]!;
        log.push(`ownership:${answer}`);
        if (answer === "fail") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "The installation record could not be read." } } satisfies Frame;
        return ok({ ownership: answer === "another-installation" ? { state: answer, owner: { kind: "cli" } } : { state: answer } });
      }
      if (r.op === "about") return ok({ version: APP, machine: "My computer", platform: "darwin", arch: "arm64", memoryBytes: 36 * 1024 ** 3 });
      if (r.op === "command-line") return ok({ launchers: [] });
      if (r.op === "update-policy") return ok({ auto: true, notify: true });
      if (r.op === "update-latest") return ok({ version: APP, checkedAt: now });
      if (r.op === "name") return ok({ computer: "My computer" });
      if (r.op === "service-status") return ok({ state: "disconnected" });
      if (r.op === "spaces") return ok({ signedInProviders: [COTAL_CLOUD_IDP], spaces: [{ space: "team", label: "My team", mode: "user", idp: COTAL_CLOUD_IDP, catalogId: "sp_team", kind: "team", role: "owner" }] });
      if (r.op === "agent-apps") return ok({ apps: [], management: owner.other ? "other-copy" : "service", ...(owner.other ? { serviceOwner: { kind: "cli" } } : {}) });
      if (r.op === "status") return ok(status());
      if (r.op === "status-watch") {
        if (version !== APP) {
          const native = f.watch === "version-mismatch"
            ? { code: "VERSION_MISMATCH", detail: { watchMode: "version-mismatch", appVersion: APP, daemonVersion: version } }
            : { code: "UNKNOWN_OP", detail: { watchMode: "refused-unknown-op", appVersion: APP, daemonVersion: version } };
          return { v: 1, event: "result", ok: false, error: { code: "VERSION_MISMATCH", message: "The running daemon and this app have different versions. Update them together before making changes.", native }, result: { status: status() } } satisfies Frame;
        }
        callbacks.get(args.onEvent!.id)!({ message: { v: 1, event: "status", ok: true, watchMode: "push", result: status() }, index: 0 });
        return await new Promise<Frame>(() => {});
      }
      if (r.op === "setup") {
        log.push("setup");
        if (f.holdSetup && !setupHeld) { setupHeld = true; await new Promise<void>(resolve => { setupGate = resolve; }); }
        if (f.setup === "seats-active") return { v: 1, event: "result", ok: false, error: { code: "LIFECYCLE_BLOCKED", message: "An agent started on this computer.", native: { code: "SEATS_ACTIVE" } } } satisfies Frame;
        if (f.setup === "refused" || f.setup === "by-owner" && owner.other) return { v: 1, event: "result", ok: false, error: { code: "CONFLICT", message: "the background service was set up by another Cotal installation, so this one cannot refresh it", native: { code: "ANOTHER_INSTALLATION", detail: { owner: { kind: "cli" } } } } } satisfies Frame;
        if (f.setup === "advances" || f.setup === "by-owner") version = APP;
        return ok({ launchReady: true, manager });
      }
      if (r.op === "repair-plan") return ok(takeoverPlan);
      if (r.op === "repair-apply") return ok({ repaired: true, steps: [] });
      return { v: 1, event: "result", ok: false, error: { code: "UNKNOWN_OP", message: "not simulated" } } satisfies Frame;
    },
  };
  const NativeURL = win.URL;
  win.URL = class extends NativeURL {
    constructor(value: string | URL, base?: string | URL) {
      if (/^cotal:/i.test(String(value))) throw new Error("Custom-scheme URL parsing unavailable");
      super(value, base);
    }
  };
  win.eval(await bundle); await settle();
  const node = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
  const count = (op: string) => calls.filter(call => call.op === op).length;
  /** Another copy stops or starts owning the service: the status, the agent apps and the next ownership reads follow. */
  const setOwner = (other: boolean, answers: Answer[]) => { owner.other = other; owner.answers = [...answers]; };
  const releaseOwnership = async () => { assert.ok(ownershipGate, "the first ownership read is held"); ownershipGate(); await settle(); };
  const releaseSetup = async () => { assert.ok(setupGate, "the first setup is held"); setupGate(); await settle(); };
  const ownershipReads = () => calls.filter(call => call.op === "about" && (call as { ownership?: boolean }).ownership).length;
  return { dom, doc, node, count, ownershipReads, advance, log, setOwner, releaseOwnership, releaseSetup };
}

/** Prints the count a cell compares, so a run's lines show it whether the cell passes or fails. */
function compared(label: string, actual: number, expected: string): number {
  console.log(`  ${label}: ${actual} (expected ${expected})`);
  return actual;
}

/** Whether the first setup came after an ownership read had answered `answer`. */
function setupFollows(a: Awaited<ReturnType<typeof app>>, answer: Answer): boolean {
  const read = a.log.indexOf(`ownership:${answer}`), setup = a.log.indexOf("setup");
  return read >= 0 && setup > read;
}

/** Restarts and repair-apply are only ever explicit: none is sent by itself in any cell. */
function noExplicitOnlyRequests(a: Awaited<ReturnType<typeof app>>): void {
  assert.equal(a.count("restart"), 0, "no restart is sent by itself");
  assert.equal(a.count("repair-apply"), 0, "no repair-apply is sent by itself");
}

for (const setup of ["refused", "older-left-running"] as const) {
  for (const watch of ["refused-unknown-op", "version-mismatch"] as const) {
    test(`another copy owns an older service (setup ${setup}, watch ${watch}): no setup loop while ownership is unchanged, and Repair stays`, async () => {
      const a = await app({ otherOwner: true, setup, watch });
      try {
        await a.advance(6_500);
        assert.equal(a.count("setup"), 0, "unconfirmed ownership authorizes no setup by itself in 6.5 s with no click");
        assert.equal(a.node("recovery-panel").hidden, false, "the Repair offer stays");
        assert.equal(a.node("recover").textContent, "Repair");
        noExplicitOnlyRequests(a);
      } finally { a.dom.window.close(); }
    });
  }
}

test("control: this copy owns an idle older service, which advances to the app's version after exactly one setup", async () => {
  const a = await app({ otherOwner: false, setup: "advances", watch: "refused-unknown-op" });
  try {
    await a.advance(6_500);
    assert.equal(a.count("setup"), 1);
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

for (const [name, agents] of [["a running agent", running], ["an unreadable agent list", unreadable]] as const) {
  test(`control: with ${name}, the window sends no setup to the other copy's older service`, async () => {
    const a = await app({ otherOwner: true, setup: "older-left-running", watch: "refused-unknown-op", agents: [...agents] });
    try {
      await a.advance(6_500);
      assert.equal(a.count("setup"), 0);
      noExplicitOnlyRequests(a);
    } finally { a.dom.window.close(); }
  });
}

// The takeover plan opened from Settings, or from the card's own Repair, which clears the card's problem so the title
// under the plan reads "Cotal is updating" until the poll's next status read (1 s while an update shows) puts the
// other-copy card back. Focus must stay where the person put it through that change.
const focusCases = [
  ["an older service (opened from Settings)", OLDER, true, "settings-repair", "refused-unknown-op"] as const,
  ...(["refused-unknown-op", "version-mismatch"] as const).map(watch => [`an older service (opened from the card's Repair, watch ${watch})`, OLDER, true, "recover", watch] as const),
  ["control: a service on the app's version", APP, false, "settings-repair", "refused-unknown-op"] as const,
];
for (const [name, version, red, opener, watch] of focusCases) {
  test(`${name} owned by another copy: with the takeover plan open and focus on Cancel, nothing moves focus or sends setup`, async () => {
    const a = await app({ otherOwner: true, setup: "refused", watch, version });
    try {
      if (opener === "recover") assert.equal(a.node("recover").textContent, "Repair", "the card offers Repair");
      const titleFocus = { calls: 0 };
      const title = a.node("connection-title"), focus = title.focus.bind(title);
      title.focus = (options?: FocusOptions) => { titleFocus.calls++; focus(options); };
      a.node<HTMLButtonElement>(opener).click(); await settle();
      assert.equal(a.node("repair-panel").hidden, false, "Repair shows the takeover plan");
      const cancel = a.node<HTMLButtonElement>("repair-cancel");
      assert.equal(cancel.hidden, false);
      cancel.focus();
      assert.equal(a.doc.activeElement, cancel);
      const before = titleFocus.calls, statuses = a.count("status");
      await a.advance(6_500);
      compared("status reads while the plan is open", a.count("status") - statuses, "at least 1");
      assert.equal(compared("title focus calls while the plan is open", titleFocus.calls - before, "0"), 0);
      assert.equal(a.doc.activeElement, cancel, `focus stays on Cancel; it is on #${(a.doc.activeElement as HTMLElement | null)?.id ?? "nothing"}`);
      assert.equal(a.count("setup"), 0, red ? "another copy's older service gets no setup by itself" : "a service on the app's version gets no setup");
      assert.equal(a.node("repair-panel").hidden, false, "the plan stays open");
      noExplicitOnlyRequests(a);
    } finally { a.dom.window.close(); }
  });
}

test("control: with the plan open but focus moved outside it, the poll's title change still takes focus to the title", async () => {
  const a = await app({ otherOwner: true, setup: "refused", watch: "version-mismatch" });
  try {
    const titleFocus = { calls: 0 };
    const title = a.node("connection-title"), focus = title.focus.bind(title);
    title.focus = (options?: FocusOptions) => { titleFocus.calls++; focus(options); };
    a.node<HTMLButtonElement>("recover").click(); await settle();
    assert.equal(a.node("repair-panel").hidden, false, "Repair shows the takeover plan");
    const outside = a.node<HTMLButtonElement>("view-connection");
    outside.focus();
    assert.equal(a.doc.activeElement, outside, "focus is outside the plan, where the person put it");
    const before = titleFocus.calls;
    await a.advance(6_500);
    assert.ok(compared("title focus calls with focus outside the plan", titleFocus.calls - before, "at least 1") >= 1, "the plan alone does not hold focus back");
    assert.equal(a.count("setup"), 0);
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

// Only a settled, current same-installation (or not-recorded) answer authorizes the window's own setup. A read that is
// pending, failed or another copy authorizes nothing, and a same-copy answer from before a failed read is not current.
test("a first ownership read that fails authorizes no setup; the next read through the existing path that answers this copy does, once", async () => {
  const a = await app({ otherOwner: false, setup: "advances", watch: "refused-unknown-op", ownership: ["fail", "same-installation"] });
  try {
    await a.advance(130_000);
    assert.equal(a.count("setup"), 1, "one setup once this copy is confirmed");
    assert.ok(setupFollows(a, "same-installation"), `the setup follows a same-installation answer: ${a.log.join(", ")}`);
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

test("a same-installation answer followed by a failed read authorizes no further setup", async () => {
  const a = await app({ otherOwner: false, setup: "older-left-running", watch: "refused-unknown-op", ownership: ["same-installation", "fail"] });
  try {
    await a.advance(130_000);
    assert.equal(a.count("setup"), 1, `the stale answer authorizes nothing after the failed read: ${a.log.join(", ")}`);
    assert.ok(setupFollows(a, "same-installation"), `the one setup follows the confirmed answer: ${a.log.join(", ")}`);
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

test("another copy, then this copy: no setup until a read answers this copy, then exactly one, and the Repair offer goes", async () => {
  const a = await app({ otherOwner: true, setup: "by-owner", watch: "refused-unknown-op" });
  try {
    await a.advance(6_500);
    assert.equal(a.count("setup"), 0, "no setup while another copy owns the service");
    assert.equal(a.node("recover").textContent, "Repair");
    a.setOwner(false, ["same-installation"]);
    a.node<HTMLButtonElement>("refresh").click(); await settle();
    await a.advance(6_500);
    assert.equal(a.count("setup"), 1, `exactly one setup after the change: ${a.log.join(", ")}`);
    assert.ok(setupFollows(a, "same-installation"), `the setup follows the same-installation answer: ${a.log.join(", ")}`);
    assert.notEqual(a.node("connection-title").textContent, "Another copy of Cotal runs the background service");
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

test("statuses that arrive while the ownership read and then the setup are open send one setup, after the answer", async () => {
  const a = await app({ otherOwner: false, setup: "advances", watch: "refused-unknown-op", holdFirstOwnership: true, holdSetup: true });
  try {
    await a.advance(130_000);
    const beforeAnswer = compared("setups while the ownership read is open", a.count("setup"), "0");
    await a.releaseOwnership();
    await a.advance(130_000);
    assert.equal(compared("setups across the statuses while setup is open", a.count("setup"), "1"), 1, a.log.join(", "));
    await a.releaseSetup();
    await a.advance(130_000);
    assert.equal(compared("setups after it finishes", a.count("setup"), "1"), 1, a.log.join(", "));
    assert.equal(beforeAnswer, 0, "no setup while the ownership read is open");
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

test("ownership reads that keep failing: a bounded number of reads and no setup by itself, then one setup after a Refresh answers this copy", async () => {
  const a = await app({ otherOwner: false, setup: "advances", watch: "refused-unknown-op", ownership: ["fail"] });
  try {
    await a.advance(300_000);
    assert.equal(compared("setups while every read fails", a.count("setup"), "0"), 0);
    const reads = compared("ownership reads in 300 s", a.ownershipReads(), "1 or 2: the startup read and at most one retry");
    assert.ok(reads >= 1 && reads <= 2, `reads: ${a.log.join(", ")}`);
    a.setOwner(false, ["same-installation"]);
    a.node<HTMLButtonElement>("refresh").click(); await settle();
    await a.advance(130_000);
    assert.equal(compared("setups after Refresh answers this copy", a.count("setup"), "1"), 1);
    assert.ok(setupFollows(a, "same-installation"), `the setup follows the same-installation answer: ${a.log.join(", ")}`);
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

test("while ownership reads keep failing, the person's own Connect still sends setup", async () => {
  const a = await app({ otherOwner: false, setup: "older-left-running", watch: "refused-unknown-op", ownership: ["fail"] });
  try {
    await a.advance(130_000);
    assert.equal(compared("setups before the press", a.count("setup"), "0"), 0);
    a.node<HTMLButtonElement>("connect").click(); await settle();
    assert.equal(compared("setups after the press", a.count("setup"), "1"), 1);
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

test("a late answer from a superseded ownership read authorizes nothing and leaves the current warning", async () => {
  // The first read is held and answers this copy late; the read Repair starts meanwhile answers another copy and is current.
  const a = await app({ otherOwner: true, setup: "by-owner", watch: "refused-unknown-op", holdFirstOwnership: true, ownership: ["another-installation", "same-installation"] });
  try {
    await a.advance(6_500);
    a.node<HTMLButtonElement>("settings-repair").click(); await settle();
    assert.equal(a.node("repair-panel").hidden, false, "Repair shows its plan");
    a.node<HTMLButtonElement>("repair-cancel").click(); await settle();
    await a.releaseOwnership();
    await a.advance(130_000);
    const current = a.log.indexOf("ownership:another-installation"), late = a.log.indexOf("ownership:same-installation");
    assert.ok(current >= 0 && late > current, `the superseded read answered after the current one: ${a.log.join(", ")}`);
    assert.equal(compared("setups after the late answer", a.count("setup"), "0"), 0);
    assert.equal(a.node("recover").textContent, "Repair", "the current other-copy warning stays");
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});

test("control: this copy confirmed and setup refused with SEATS_ACTIVE: one setup, then the existing wait holds", async () => {
  const a = await app({ otherOwner: false, setup: "seats-active", watch: "refused-unknown-op" });
  try {
    await a.advance(130_000);
    assert.equal(compared("setups in 130 s after SEATS_ACTIVE", a.count("setup"), "1"), 1);
    noExplicitOnlyRequests(a);
  } finally { a.dom.window.close(); }
});
