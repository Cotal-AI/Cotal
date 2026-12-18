import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// An installed app whose connector declares a setup provider offers "Set up chats". The row only opens the detail; the detail's one
// button sends one agent-app-setup, and only the status read after it can say "Set up". An app with no provider has neither the
// button nor the fact. These cases drive the real panel class, bundled for a jsdom window, against a stand-in service.
let bundled: Promise<string> | undefined;
function panelBundle(): Promise<string> {
  return bundled ??= (async () => {
    const output = await build({ logLevel: "silent", configFile: false, build: { write: false, lib: { entry: fileURLToPath(new URL("../src/agent-apps.ts", import.meta.url)), formats: ["iife"], name: "agentApps" } } });
    const result = Array.isArray(output) ? output[0] : output;
    assert.ok("output" in result);
    const chunk = result.output.find(file => file.type === "chunk");
    assert.ok(chunk && "code" in chunk);
    return chunk.code;
  })();
}
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

type Row = { action?: "connector"; label: string; state: "ok" | "warn" | "error" | "off"; text: string };
const EXPLAIN = "Adds Cotal's chat tools to Claude Code for you, in your own Claude Code settings. Nothing else changes.";
// A terminal sentence in a row's text must never become the app's message; it may only appear under Details.
const TERMINAL = "not installed · run `cotal setup` in a terminal";
const marked = (label: string, state: Row["state"], text = TERMINAL): Row => ({ action: "connector", label, state, text });
const NOT_SET_UP: Row[] = [marked("Plugin", "off"), marked("Wake channel", "off")];
const SET_UP: Row[] = [marked("Plugin", "ok", "installed"), marked("Wake channel", "ok", "enabled")];
const MIXED: Row[] = [marked("Plugin", "ok", "installed"), marked("Wake channel", "off")];
const WARNING: Row[] = [marked("Plugin", "warn", "stale"), marked("Wake channel", "ok", "enabled")];
const SKILLS_ONLY: Row[] = [{ label: "Skills", state: "ok", text: "current" }];

/** The provider fields the service adds to an app it lists. The app type does not carry them yet, so they are attached loosely. */
const withChats = (app: AgentApp, rows: Row[] | undefined): AgentApp =>
  ({ ...app, chats: { title: "Set up chats", explain: EXPLAIN, setup: true, ...(rows ? { rows } : {}) } }) as unknown as AgentApp;
/** The same app when its provider says its setup is unavailable here: the entry carries no setup action. */
const unavailable = (app: AgentApp, rows: Row[]): AgentApp => {
  const { setup: _setup, ...chats } = (withChats(app, rows) as unknown as { chats: Record<string, unknown> }).chats;
  return { ...app, chats } as unknown as AgentApp;
};
const claude = (extra: Partial<AgentApp> = {}): AgentApp => ({
  name: "claude", title: "Claude Code", maker: "Anthropic", state: "signed-in", missing: [], version: "1.0.0", install: { source: "claude.ai" }, signIn: true, ...extra,
});
const jcode: AgentApp = { name: "jcode", title: "Jcode", maker: "Jcode", state: "installed", version: "1.0.0", install: { source: "jcode.dev" } };

interface Service { listed: AgentApp[]; setup: "ok" | "fails"; hold?: Promise<void> }

async function openWindow(service: Service) {
  const requests: string[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; refresh?: boolean }) {
      if (request.op === "agent-apps") { requests.push(request.refresh ? "agent-apps:refresh" : "agent-apps"); return reply({ apps: service.listed, management: "service" }); }
      requests.push(`${request.op}:${request.name}`);
      await service.hold;
      if (service.setup === "fails") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "Claude Code refused the chat setup", remedy: "Sign in to Claude Code again, then choose Set up chats" } };
      // The reply carries the app as it was: only a later status read can show the new state.
      const before = service.listed.find(item => item.name === request.name);
      service.listed = service.listed.map(item => item.name === request.name ? withChats(item, SET_UP) : item);
      return reply({ app: before });
    },
  };
  const dom = new JSDOM(PANEL, { runScripts: "outside-only", url: "http://localhost" });
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke() { throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const { list, message, refresh, detail, listParts } = panelParts(doc);
  const render = () => panel.renderPanel(list, message, refresh, detail, listParts);
  await panel.load();
  render();
  const rowButton = (name: string, label: string) => list.querySelector<HTMLButtonElement>(`[data-app="${name}"] .app-action button[aria-label="${label}"]`);
  const detailButton = (label: string) => detail.body.querySelector<HTMLButtonElement>(`.app-action button[aria-label="${label}"]`);
  const fact = (label: string) => [...detail.body.querySelectorAll("dt")].find(term => term.textContent === label)?.nextElementSibling?.textContent;
  const press = async (button: HTMLButtonElement | null | undefined) => { assert.ok(button, "the button is there"); button.click(); await settle(); render(); };
  return { dom, panel, doc, list, detail, message, render, requests, rowButton, detailButton, fact, press, rowStatus: (name: string) => list.querySelector(`[data-app="${name}"] .app-status`)?.textContent ?? "" };
}

test("a: the row's Set up chats… opens the detail and sends no request", async () => {
  const w = await openWindow({ listed: [withChats(claude(), NOT_SET_UP), jcode], setup: "ok" });
  try {
    assert.match(w.rowStatus("claude"), /not set up for your chats/, "the row says so");
    const before = w.requests.length;
    await w.press(w.rowButton("claude", "Set up chats…: Claude Code"));
    assert.equal(w.panel.detailOpen, true, "the detail is open");
    assert.deepEqual(w.requests.slice(before), [], "opening the detail sends nothing");
  } finally { w.dom.window.close(); }
});

test("a: the row offers it for an installed, signed-in app in every state except Set up", async () => {
  for (const [label, app, shown] of [
    ["set up", withChats(claude(), SET_UP), false],
    ["signed out", withChats(claude({ state: "signed-out" }), NOT_SET_UP), false],
    ["not installed", withChats(claude({ state: "missing", missing: ["claude"] }), NOT_SET_UP), false],
    ["not set up", withChats(claude(), NOT_SET_UP), true],
    ["needs attention", withChats(claude(), WARNING), true],
    ["a mix of ok and off", withChats(claude(), MIXED), true],
    ["no marked rows", withChats(claude(), SKILLS_ONLY), true],
  ] as const) {
    const w = await openWindow({ listed: [app], setup: "ok" });
    try { assert.equal(Boolean(w.rowButton("claude", "Set up chats…: Claude Code")), shown, label); } finally { w.dom.window.close(); }
  }
});

test("b: one press in the detail sends one agent-app-setup, then reads status again, and only that read says Set up", async () => {
  let release!: () => void;
  const service: Service = { listed: [withChats(claude(), NOT_SET_UP), jcode], setup: "ok", hold: new Promise<void>(resolve => { release = resolve; }) };
  const w = await openWindow(service);
  try {
    w.panel.open("claude"); w.render();
    assert.equal(w.fact("Your own chats"), "Not set up");
    assert.match(w.detail.body.textContent ?? "", new RegExp(EXPLAIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the provider's own words, once");
    const before = w.requests.length;
    const button = w.detailButton("Set up chats: Claude Code");
    assert.ok(button, "the detail has the button");
    button.click(); await settle(); w.render();
    assert.match(w.detail.body.textContent ?? "", /Setting up chats…/, "progress while it runs");
    assert.equal(w.detailButton("Set up chats: Claude Code")?.disabled, true, "the button is disabled while it runs");
    w.detailButton("Set up chats: Claude Code")?.click(); await settle();
    assert.deepEqual(w.requests.slice(before), ["agent-app-setup:claude"], "one request while it runs");
    assert.equal(w.fact("Your own chats"), "Not set up", "the setup's own reply does not say Set up");
    release(); await settle(); w.render();
    assert.deepEqual(w.requests.slice(before), ["agent-app-setup:claude", "agent-apps"], "one setup, then one plain status read");
    assert.equal(w.fact("Your own chats"), "Set up", "the status read says it");
    assert.equal(w.detailButton("Set up chats: Claude Code"), null, "nothing left to set up");
  } finally { w.dom.window.close(); }
});

test("c: a failed setup shows the provider's error and remedy, sends no second request and keeps the button", async () => {
  const w = await openWindow({ listed: [withChats(claude(), NOT_SET_UP)], setup: "fails" });
  try {
    w.panel.open("claude"); w.render();
    const before = w.requests.length;
    await w.press(w.detailButton("Set up chats: Claude Code"));
    await settle(); w.render();
    const shown = `${w.detail.body.textContent} ${w.message.textContent}`;
    assert.match(shown, /Claude Code refused the chat setup/, "the provider's error");
    assert.match(shown, /Sign in to Claude Code again, then choose Set up chats/, "and its remedy");
    assert.deepEqual(w.requests.slice(before), ["agent-app-setup:claude"], "no second request and no automatic retry");
    assert.notEqual(w.fact("Your own chats"), "Set up", "a failure never says Set up");
    const again = w.detailButton("Set up chats: Claude Code");
    assert.ok(again && !again.disabled, "the button stays enabled");
  } finally { w.dom.window.close(); }
});

for (const [label, rows] of [["no rows", undefined], ["empty rows", [] as Row[]], ["only unmarked rows", SKILLS_ONLY]] as const) {
  test(`d: ${label} never read as Set up: the fact says Cotal can't check this`, async () => {
    const w = await openWindow({ listed: [withChats(claude(), rows)], setup: "ok" });
    try {
      w.panel.open("claude"); w.render();
      assert.equal(w.fact("Your own chats"), "Cotal can't check this");
      assert.doesNotMatch(w.rowStatus("claude"), /(?<!not )set up for your chats/, "the row never claims it");
    } finally { w.dom.window.close(); }
  });
}

test("e: an app with no setup provider has no button and no Your own chats fact", async () => {
  const w = await openWindow({ listed: [withChats(claude(), SET_UP), jcode], setup: "ok" });
  try {
    assert.equal(w.rowButton("jcode", "Set up chats…: Jcode"), null, "no row action");
    w.panel.open("jcode"); w.render();
    assert.equal(w.detailButton("Set up chats: Jcode"), null, "no detail button");
    assert.equal(w.fact("Your own chats"), undefined, "no fact");
    assert.doesNotMatch(w.detail.body.textContent ?? "", /chats/i, "nothing about chats");
  } finally { w.dom.window.close(); }
});

for (const [label, rows, said] of [["a mix of ok and off", MIXED, "Needs attention"], ["a warning", WARNING, "Needs attention"], ["all off", NOT_SET_UP, "Not set up"], ["all ok", SET_UP, "Set up"]] as const) {
  test(`state: ${label} reads ${said}`, async () => {
    const w = await openWindow({ listed: [withChats(claude(), rows)], setup: "ok" });
    try {
      w.panel.open("claude"); w.render();
      assert.equal(w.fact("Your own chats"), said);
      const button = w.detailButton("Set up chats: Claude Code");
      assert.equal(Boolean(button), said !== "Set up", "the button is there in every state except Set up");
    } finally { w.dom.window.close(); }
  });
}

test("rows without the marker are ignored: Skills ok beside a marked off row still reads Not set up", async () => {
  const w = await openWindow({ listed: [withChats(claude(), [...NOT_SET_UP, { label: "Skills", state: "ok", text: "current" }])], setup: "ok" });
  try {
    w.panel.open("claude"); w.render();
    assert.equal(w.fact("Your own chats"), "Not set up");
  } finally { w.dom.window.close(); }
});

test("a provider's row text stays under Details and never becomes the fact, the status or the message", async () => {
  const w = await openWindow({ listed: [withChats(claude(), NOT_SET_UP)], setup: "ok" });
  try {
    assert.doesNotMatch(w.rowStatus("claude"), /cotal setup|terminal|`/, "the row status carries no terminal sentence");
    w.panel.open("claude"); w.render();
    const outside = [...w.detail.body.children].filter(node => node.tagName !== "DETAILS").map(node => node.textContent).join(" ");
    assert.doesNotMatch(outside, /cotal setup|in a terminal/, "nothing outside Details repeats it");
    assert.doesNotMatch(w.message.textContent ?? "", /cotal setup|in a terminal/);
    const details = w.detail.body.querySelector("details");
    assert.ok(details, "there is a Details disclosure");
    assert.match(details.textContent ?? "", /Plugin: .*run `cotal setup` in a terminal/, "every marked row's label and text is in it");
    assert.match(details.textContent ?? "", /Wake channel: /);
  } finally { w.dom.window.close(); }
});

test("an entry with no setup action shows no button in any state, and the provider's rows still decide the state", async () => {
  for (const [label, rows, said] of [["not set up", NOT_SET_UP, "Not set up"], ["needs attention", WARNING, "Needs attention"], ["no marked rows", SKILLS_ONLY, "Cotal can't check this"], ["set up", SET_UP, "Set up"]] as const) {
    const w = await openWindow({ listed: [unavailable(claude(), [...rows])], setup: "ok" });
    try {
      assert.equal(w.rowButton("claude", "Set up chats…: Claude Code"), null, `${label}: no row action`);
      assert.doesNotMatch(w.rowStatus("claude"), /for your chats|need attention|check your chats/, `${label}: the row says nothing about setting up`);
      w.panel.open("claude"); w.render();
      assert.equal(w.fact("Your own chats"), said, `${label}: the provider's own rows still decide the state text`);
      assert.equal(w.detailButton("Set up chats: Claude Code"), null, `${label}: no detail button`);
      assert.ok(w.requests.every(request => !request.startsWith("agent-app-setup")), `${label}: nothing sent`);
    } finally { w.dom.window.close(); }
  }
});
