import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AppUpdateReceipt } from "../src/app-update";
import { COTAL_CLOUD_IDP, type Frame, type Request } from "../src/model.ts";

// After an update on an installed Mac receipt, the window opens before the background service has answered once.
// The built renderer runs as it ships; only the native boundary is simulated, and the first status reply is held.
const { JSDOM } = createRequire(import.meta.url)("jsdom");
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const bundle = build({ root: fileURLToPath(new URL("..", import.meta.url)), logLevel: "silent", build: { write: false } }).then(output => {
  assert.ok(!Array.isArray(output) && "output" in output);
  const entry = output.output.find(file => file.type === "chunk" && file.isEntry);
  assert.ok(entry && "code" in entry); return entry.code;
});

const CHECKING = "Checking the background service…";
const RESTARTING = /Restarting/;
const manager = { space: "team", state: "answering", instanceId: "m1", hostingIntent: true, connectors: [{ agent: "claude", state: "available" }] };
const account = { idpUrl: COTAL_CLOUD_IDP, sub: "user-1", mode: "account", hostSupport: "supported", spaces: [{ space: "team", desired: true, observed: "connected" }] };

type Reply = "idle-target" | "unknown-inventory" | "older" | "not-running";
interface Fixture { from: string; target: string; reopen: boolean; reply: Reply }

async function app(f: Fixture) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/<script\b[^>]*><\/script>/g, "");
  const dom = new JSDOM(html, { url: "http://localhost/", pretendToBeVisual: true, runScripts: "outside-only" });
  const win = dom.window, doc = win.document as Document;
  const calls: Request[] = [];
  const receipt = { schema: 1, from: f.from, target: f.target, phase: "installed", reopen: f.reopen, relaunchPending: true, reason: null } as unknown as AppUpdateReceipt;
  win.setTimeout = () => 1; win.clearTimeout = () => {};
  win.setInterval = () => 2; win.clearInterval = () => {};
  Object.defineProperty(win.navigator, "clipboard", { value: { writeText: async () => {} } });
  win.HTMLImageElement.prototype.decode = async () => {};
  // Every text Home's description and Settings' update summary hold, from the first one, in order.
  const paints = { home: [] as string[], settings: [] as string[] };
  const note = () => {
    for (const [key, id] of [["home", "connection-description"], ["settings", "settings-update-summary"]] as const) {
      const value = doc.getElementById(id)?.textContent ?? "";
      if (value && paints[key].at(-1) !== value) paints[key].push(value);
    }
  };
  new win.MutationObserver(note).observe(doc, { subtree: true, childList: true, characterData: true });
  let releaseFirstStatus: (() => void) | undefined, statusReads = 0;
  const callbacks = new Map<number, (frame: unknown) => void>(); let next = 0;
  const ok = (result: Record<string, unknown>): Frame => ({ v: 1, event: "result", ok: true, result });
  const statusReply = (): Frame => {
    if (f.reply === "not-running") return { v: 1, event: "result", ok: false, error: { code: "NOT_RUNNING", message: "The background service is not running on this computer." } };
    const version = f.reply === "older" ? f.from : f.target;
    const agents = f.reply === "unknown-inventory" ? [{ space: "team", state: "unreadable" }] : [];
    return ok({ state: "ready", version, managers: [manager], agents, account });
  };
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
      if (r.op === "about") return ok({ version: f.target, machine: "My computer", platform: "darwin", arch: "arm64", memoryBytes: 36 * 1024 ** 3 });
      if (r.op === "command-line") return ok({ launchers: [] });
      if (r.op === "update-policy") return ok({ auto: true, notify: true });
      if (r.op === "update-latest") return ok({ version: f.target, checkedAt: Date.now() });
      if (r.op === "name") return ok({ computer: "My computer" });
      if (r.op === "spaces") return ok({ signedInProviders: [COTAL_CLOUD_IDP], spaces: [{ space: "team", label: "My team", mode: "user", idp: COTAL_CLOUD_IDP, catalogId: "sp_team", kind: "team", role: "owner" }] });
      if (r.op === "agent-apps") return ok({ apps: [], management: "service" });
      if (r.op === "status") {
        if (++statusReads === 1) await new Promise<void>(resolve => { releaseFirstStatus = resolve; });
        return statusReply();
      }
      if (r.op === "status-watch") return await new Promise<Frame>(() => {});
      return { v: 1, event: "result", ok: false, error: { code: "UNKNOWN_OP", message: "not simulated" } } satisfies Frame;
    },
  };
  win.eval(await bundle); await settle();
  const node = (id: string) => doc.getElementById(id) as HTMLElement;
  const release = async () => { assert.ok(releaseFirstStatus, "the first status read is held"); releaseFirstStatus(); await settle(); };
  const count = (op: string) => calls.filter(call => call.op === op).length;
  return { dom, node, paints, release, count };
}

/** Prints what a cell compares, so a run shows it whether the cell passes or fails. */
function shown(label: string, values: readonly string[]): readonly string[] {
  console.log(`  ${label}: ${JSON.stringify(values)}`);
  return values;
}

for (const [from, target] of [["0.205.0", "0.205.1"], ["0.205.0", "0.206.0"]] as const) {
  for (const reopen of [true, false]) {
    test(`before the first reply after ${from} to ${target} (reopen ${reopen}), Home and Settings say the service is being checked, not restarted`, async () => {
      const a = await app({ from, target, reopen, reply: "idle-target" });
      try {
        assert.equal(a.count("status"), 1, "the first status read is open");
        const home = shown("Home before the reply", a.paints.home), settings = shown("Settings before the reply", a.paints.settings);
        assert.ok(home.length > 0, "Home painted before the reply");
        assert.equal(home.filter(text => RESTARTING.test(text)).length, 0, "Home never says Restarting before the reply");
        assert.equal(settings.filter(text => RESTARTING.test(text)).length, 0, "Settings never says Restarting before the reply");
        assert.equal(a.node("connection-description").textContent, CHECKING);
        assert.equal(a.node("settings-update-summary").textContent, CHECKING);
        assert.equal(a.count("setup"), 0, "no setup is sent");
        assert.equal(a.count("restart"), 0, "no restart is sent");
      } finally { a.dom.window.close(); }
    });
  }
}

// After the first reply the window says what it says today for each kind of reply.
// The update line sits beside the connection (#applied-update); a reply with none leaves Home's own description.
for (const [reply, home, line] of [
  ["idle-target", /^(?!Checking the background service).*$/, "description"],
  ["unknown-inventory", /^Checking agent apps…$/, "applied-update"],
  // An older idle service gets the window's one automatic setup after the reply (the stub answers it UNKNOWN_OP, so the service
  // stays older); the interval then holds the next attempt, so Home and Settings say the service is being checked.
  ["older", /^Checking the background service…$/, "applied-update"],
  ["not-running", /^Restarting the background service…$/, "description"],
] as const) {
  test(`control: after the first reply (${reply}), Home says what it says today`, async () => {
    const a = await app({ from: "0.205.0", target: "0.205.1", reopen: true, reply });
    try {
      await a.release();
      const now = a.node(line === "description" ? "connection-description" : "applied-update").textContent ?? "";
      shown(`Home after the reply (${reply})`, [now]);
      assert.match(now, home);
      assert.equal(a.count("restart"), 0, "no restart is sent");
      if (line === "applied-update") assert.equal(a.node("recovery-panel").hidden, true, "a wait offers no Repair");
      if (reply === "unknown-inventory") assert.equal(a.node("connection-title").textContent, "This computer is connected");
      if (reply === "older") {
        assert.equal(a.count("setup"), 1, "one automatic setup, and no second within the interval");
        assert.equal(a.node("settings-update-summary").textContent, CHECKING, "Settings says what Home says");
      }
    } finally { a.dom.window.close(); }
  });
}
