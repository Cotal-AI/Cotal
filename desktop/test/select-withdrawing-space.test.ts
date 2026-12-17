import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { COTAL_CLOUD_IDP, type Frame, type Request } from "../src/model.ts";

// Home must not offer Connect, by click or by the window's automatic service setup, for a space the catalog lists, this computer has
// no row for, and whose hosted Manager is being withdrawn or cleaned up, or cannot be read. A Manager that is only starting or
// answering without a connector is the control: that space stays selectable so its reason shows.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const bundle = build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } }).then(output => {
  assert.ok(!Array.isArray(output) && "output" in output);
  const entry = output.output.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry && "code" in entry); return entry.code;
});

type Row = Record<string, unknown>;
interface Fixture { older: boolean; managers?: Row[]; rows: Row[] }

async function app(f: Fixture) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window, doc = win.document as Document;
  const calls: Request[] = [];
  win.setTimeout = () => 1; win.clearTimeout = () => {};
  win.setInterval = () => 2; win.clearInterval = () => {};
  win.HTMLImageElement.prototype.decode = async () => {};
  const callbacks = new Map<number, (frame: unknown) => void>(); let next = 0;
  const ok = (result: Record<string, unknown>): Frame => ({ v: 1, event: "result", ok: true, result });
  const appVersion = "0.205.1";
  const account = { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "other", desired: true, observed: "connected" }, ...f.rows] };
  win.isTauri = true;
  win.__TAURI_INTERNALS__ = {
    transformCallback(fn: (frame: unknown) => void) { callbacks.set(++next, fn); return next; }, unregisterCallback() {},
    async invoke(cmd: string, args: { request?: Request & { ownership?: boolean } } = {}) {
      if (cmd === "plugin:event|listen") return ++next;
      if (cmd === "desktop_presence") return { loginEnabled: false, relocationOffer: false, pinOffer: false, pinMessage: "" };
      if (cmd === "take_command_line_note") return false;
      if (cmd === "app_update_check" || cmd === "app_update_apply") return { phase: "unconfigured" };
      if (cmd === "app_update_receipt") return undefined;
      if (cmd === "app_update_service_record") return null;
      if (cmd === "app_platform") return "darwin";
      if (cmd !== "daemon_request") return null;
      const r = args.request!; calls.push(r);
      if (r.op === "about" && r.ownership) return ok({ ownership: { state: "same-installation" } });
      if (r.op === "about") return ok({ version: appVersion, machine: "My computer", platform: "darwin", arch: "arm64", memoryBytes: 36 * 1024 ** 3 });
      if (r.op === "command-line") return ok({ launchers: [] });
      if (r.op === "update-policy") return ok({ auto: true, notify: true });
      if (r.op === "update-latest") return ok({ version: appVersion, checkedAt: Date.now() });
      if (r.op === "name") return ok({ computer: "My computer" });
      if (r.op === "spaces") return ok({ signedInProviders: [COTAL_CLOUD_IDP], spaces: [{ space: "first", label: "First", mode: "user", idp: COTAL_CLOUD_IDP, catalogId: "sp_first", kind: "team", role: "owner" }] });
      if (r.op === "agent-apps") return ok({ apps: [], management: "service" });
      if (r.op === "status") return ok({ state: "ready", version: f.older ? "0.205.0" : appVersion, ...(f.managers ? { managers: f.managers } : {}), agents: [], account });
      if (r.op === "status-watch") return await new Promise<Frame>(() => {});
      return { v: 1, event: "result", ok: false, error: { code: "UNKNOWN_OP", message: "not simulated" } } satisfies Frame;
    },
  };
  win.eval(await bundle); await settle();
  const connect = doc.getElementById("connect") as HTMLButtonElement;
  const setups = () => calls.filter(call => call.op === "setup").length;
  return { win, connect, setups, selected: () => (doc.getElementById("space") as HTMLSelectElement).value };
}

const withdrawing = { space: "first", state: "answering", hostingIntent: false, instanceId: "m1", connectors: [] };
const cleaning = { space: "first", state: "answering", registrationCleanup: true, instanceId: "m1", connectors: [] };
const removedRow = { space: "first", desired: false, observed: "removed on this computer" };

// Red before the fix: the space has no local row, so only the Manager list speaks for it.
const noRow: readonly (readonly [string, Row[] | undefined])[] = [
  ["a non-launch-ready Manager that is withdrawing (hostingIntent false)", [withdrawing]],
  ["a Manager with registration cleanup", [cleaning]],
  ["no Manager list at all", undefined],
];
for (const [label, managers] of noRow) {
  test(`no local row, ${label}: Connect stays disabled and a click sends no setup`, async () => {
    const a = await app({ older: false, managers, rows: [] });
    try {
      a.connect.click(); a.connect.dispatchEvent(new a.win.Event("click")); await settle();
      assert.equal(a.setups(), 0, "no setup request");
      assert.equal(a.connect.disabled, true, "Connect is disabled");
    } finally { a.win.close(); }
  });
  test(`no local row, ${label}: the automatic service setup sends no setup`, async () => {
    const a = await app({ older: true, managers, rows: [] });
    try {
      assert.equal(a.setups(), 0, "the window does not set the space up by itself");
      assert.equal(a.connect.disabled, true, "Connect is disabled");
    } finally { a.win.close(); }
  });
}

// Control: with a local row that the redesign already lists for review, the same Managers stay unselectable.
for (const [label, managers] of [["a withdrawing Manager", [withdrawing]], ["a Manager with registration cleanup", [cleaning]]] as const) {
  test(`control: a removed row with ${label} stays unselectable, by click and by automatic setup`, async () => {
    for (const older of [false, true]) {
      const a = await app({ older, managers: [...managers], rows: [removedRow] });
      try {
        a.connect.click(); a.connect.dispatchEvent(new a.win.Event("click")); await settle();
        assert.equal(a.setups(), 0, `older ${older}: no setup request`);
        assert.equal(a.connect.disabled, true, `older ${older}: Connect is disabled`);
      } finally { a.win.close(); }
    }
  });
}

// Control: a Manager that is only starting, or answering without a connector yet, and has no explicit hostingIntent, stays selectable.
for (const [label, state] of [["starting", "starting"], ["answering without a connector", "answering"]] as const) {
  test(`control: no local row, a ${label} Manager stays selectable and the automatic setup runs once`, async () => {
    const manager = { space: "first", state, instanceId: "m1", connectors: [] };
    const manual = await app({ older: false, managers: [manager], rows: [] });
    try {
      assert.equal(manual.selected(), "first", "the space is selected");
      assert.equal(manual.connect.disabled, false, "Connect is enabled");
    } finally { manual.win.close(); }
    const automatic = await app({ older: true, managers: [manager], rows: [] });
    try { assert.equal(automatic.setups(), 1, "one automatic setup"); } finally { automatic.win.close(); }
  });
}
