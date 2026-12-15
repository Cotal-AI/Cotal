import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// An install or sign-in that fails while the person reads another app's setup says so there: one short notice inside the open
// detail, after its heading and before its body, with one button that only opens the failed app's setup. It takes no focus, never
// replaces the panel's status line, and goes on Back, on another detail, or when the failure no longer stands. A sign-in whose
// state can't be read is not a failure. These cases drive the real panel class, bundled for a jsdom window.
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

/** How the held action ends: refused by the service, or a finished sign-in that reports the app signed out or unreadable. */
type End = "refused" | "signed-out" | "auth-unknown";

async function openPanel(initial: AgentApp[]) {
  let listed = initial;
  let end: End = "refused";
  const requests: string[] = [];
  const held: (() => void)[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string }) {
      if (request.op === "agent-apps") { requests.push("agent-apps"); return reply({ apps: listed, management: "local" }); }
      requests.push(`${request.op}:${request.name}`);
      await new Promise<void>(resolve => held.push(resolve));
      const found = listed.find(item => item.name === request.name)!;
      if (end === "refused") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } };
      return reply({ app: { ...found, state: end } });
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
  /** What the open detail shows between its heading and its body: the notice, if there is one. */
  const notices = () => {
    const nodes: HTMLElement[] = [];
    for (let node = detail.body.previousElementSibling as HTMLElement | null; node && !node.contains(detail.title) && node.id !== "app-detail-back"; node = node.previousElementSibling as HTMLElement | null) nodes.unshift(node);
    return nodes.filter(node => !node.hidden && (node.textContent ?? "").trim() !== "");
  };
  return {
    dom, doc, panel, render, detail, message, notices,
    endAs: (next: End) => { end = next; },
    list: (next: AgentApp[]) => { listed = next; },
    press: async (label: string) => { render(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); await settle(); render(); },
    release: async () => { held.splice(0).forEach(resolve => resolve()); await settle(); render(); },
    actions: () => requests.filter(request => request !== "agent-apps"),
  };
}

const opencode: AgentApp = { name: "opencode", title: "OpenCode", maker: "SST", state: "installed", version: "1.0.0", install: { source: "opencode.ai" } };
const jcode: AgentApp = { name: "jcode", title: "Jcode", maker: "Jeremy Huang", state: "missing", missing: ["jcode"], install: { source: "jcode.sh" } };
const pi: AgentApp = { name: "pi", title: "pi", maker: "Mario Zechner", state: "missing", missing: ["pi"], install: { source: "pi.example" } };
const hermesUv: AgentApp = { name: "hermes", title: "Hermes", maker: "Nous Research", state: "missing", missing: ["uv"], install: { source: "astral.sh" } };
const hermesPackage: AgentApp = { ...hermesUv, package: "hermes-agent", missing: ["hermes"] };
const signIn = (name: "codex" | "claude"): AgentApp => ({
  name, title: name === "codex" ? "Codex" : "Claude Code", maker: name === "codex" ? "OpenAI" : "Anthropic", state: "signed-out", version: "1.0.0",
  install: { source: name === "codex" ? "chatgpt.com" : "claude.ai" }, signIn: true,
});

type Case = { app: AgentApp; label: string; press: string; end: End; notice: string; red: true };
const CASES: Case[] = [
  { app: jcode, label: "Jcode's install refused", press: "Install: Jcode", end: "refused", notice: "Cotal couldn’t install Jcode.", red: true },
  { app: pi, label: "pi's install refused", press: "Install: pi", end: "refused", notice: "Cotal couldn’t install pi.", red: true },
  { app: hermesUv, label: "Hermes's official uv install refused", press: "Install: Hermes", end: "refused", notice: "Cotal couldn’t install uv for Hermes.", red: true },
  { app: hermesPackage, label: "Hermes's own package install refused", press: "Install: Hermes", end: "refused", notice: "Cotal couldn’t install Hermes.", red: true },
  ...(["codex", "claude"] as const).flatMap(name => {
    const app = signIn(name);
    return [
      { app, label: `${app.title}'s sign-in refused`, press: `Sign in: ${app.title}`, end: "refused" as const, notice: `${app.title} sign-in did not finish.`, red: true as const },
      { app, label: `${app.title}'s sign-in finished still signed out`, press: `Sign in: ${app.title}`, end: "signed-out" as const, notice: `You’re still signed out of ${app.title}.`, red: true as const },
    ];
  }),
];

/** Start the action on the app's row, open OpenCode's setup while it is held, then let it end. */
async function failElsewhere(c: { app: AgentApp; press: string; end: End }) {
  const a = await openPanel([opencode, c.app]);
  a.endAs(c.end);
  await a.press(c.press);
  a.panel.open("opencode"); a.render();
  const focused = a.doc.activeElement;
  const status = a.message.textContent;
  await a.release();
  return { a, focused, status };
}

function reported(run: () => Promise<void>) {
  return async () => {
    try { await run(); } catch (error) {
      // A run's receipt keeps a line that starts with FAILED but not the assertion message, so the failing check is printed.
      console.log(`  FAILED: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      throw error;
    }
  };
}

for (const c of CASES) {
  test(`${c.label} while OpenCode's setup is open: one notice there, its button opens the failed app at Try again`, reported(async () => {
    const { a, focused, status } = await failElsewhere(c);
    try {
      const shown = a.notices();
      assert.equal(shown.length, 1, "one notice in the open detail");
      assert.equal(shown[0]!.nextElementSibling, a.detail.body, "the notice sits after the heading and before the body");
      const buttons = [...shown[0]!.querySelectorAll("button")];
      assert.equal(shown[0]!.textContent?.replace(buttons.map(b => b.textContent).join(""), "").trim(), c.notice, "the notice's words");
      assert.deepEqual(buttons.map(b => b.textContent), [`Open ${c.app.title} setup`], "one button that opens the failed app's setup");
      assert.equal(shown[0]!.querySelector("[role=status], [aria-live]"), null, "no second live region");
      assert.equal(a.doc.activeElement, focused, "the notice takes no focus");
      assert.equal(a.message.textContent, status, "the panel's status line is left alone");
      const sent = a.actions().length;
      buttons[0]!.click(); await settle(); a.render();
      assert.equal(a.detail.title.textContent, c.app.title, "the failed app's setup opens");
      assert.equal(a.doc.activeElement, a.detail.title, "at its heading");
      assert.equal(a.detail.body.querySelector(".app-action button")?.getAttribute("aria-label"), `Try again: ${c.app.title}`, "with its Try again");
      assert.deepEqual(a.notices(), [], "the notice goes once the failed app's setup is open");
      assert.equal(a.actions().length, sent, "opening it sends nothing");
    } finally { a.dom.window.close(); }
  }));
  test(`guard: ${c.label} while OpenCode's setup is open, then Back and OpenCode again: no notice comes back`, reported(async () => {
    const { a } = await failElsewhere(c);
    try {
      a.panel.close(); a.render();
      a.panel.open("opencode"); a.render();
      assert.deepEqual(a.notices(), [], "no stale notice on return");
    } finally { a.dom.window.close(); }
  }));
}

for (const name of ["codex", "claude"] as const) {
  const app = signIn(name);
  test(`control: ${app.title}'s sign-in finished but unreadable while OpenCode's setup is open is not a failure: no failed notice, no Try again`, reported(async () => {
    const { a } = await failElsewhere({ app, press: `Sign in: ${app.title}`, end: "auth-unknown" });
    try {
      const words = a.notices().map(node => node.textContent ?? "").join(" ");
      assert.doesNotMatch(words, /did not finish|still signed out|couldn’t install/, "no failed notice");
      a.panel.open(name); a.render();
      assert.equal(a.detail.body.querySelector(".app-action button")?.getAttribute("aria-label"), `Check again: ${app.title}`, "its own setup offers Check again");
    } finally { a.dom.window.close(); }
  }));
}

test("control: a failure seen on the failed app's own setup shows no second notice there", reported(async () => {
  const a = await openPanel([opencode, jcode]);
  try {
    a.panel.open("jcode"); a.render();
    a.detail.body.querySelector<HTMLButtonElement>(".app-action button")!.click(); await settle(); a.render();
    await a.release();
    assert.deepEqual(a.notices(), [], "the detail's own status says it");
    assert.match(a.detail.body.textContent ?? "", /Couldn’t install/);
  } finally { a.dom.window.close(); }
}));
