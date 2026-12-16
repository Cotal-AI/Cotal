import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// An account status that could not be read is not a signed-out account. These cases drive the real panel class, bundled for a jsdom window,
// against a stand-in service that answers an install or a sign-in with the row the case gives. They are guards, green today: the window already
// goes on to sign in only for a row that reads signed out, and already offers Check again, not Sign in, for one that reads unable to check. The
// daemon's cells are what turn red when a status that could not be read is answered as signed out, because that row is what makes the window
// sign in. Evidence from a stand-in, never from the service.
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

const app = (name: string, title: string, state: AgentApp["state"]): AgentApp => ({
  name, title, maker: "Maker", state, signIn: true, install: { source: `${name}.example` },
  ...(state === "missing" ? { missing: [name] } : { version: "1.0.0" }),
} as AgentApp);

/** `installAs` is the row an install answers; `listedAs` is the row a plain list read shows for the app. */
async function openPanel(initial: AgentApp[], installAs: AgentApp["state"]) {
  const requests: string[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; refresh?: boolean }) {
      requests.push(request.op === "agent-apps" ? (request.refresh ? "agent-apps:refresh" : "agent-apps") : `${request.op}:${request.name}`);
      if (request.op === "agent-apps") return reply({ apps: initial, management: "local" });
      const found = initial.find(item => item.name === request.name)!;
      if (request.op === "agent-app-install") return reply({ app: { ...found, state: installAs, missing: [] } });
      return reply({ app: { ...found, state: "signed-in" } });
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
  const labels = (name: string) => [...list.querySelectorAll<HTMLButtonElement>(`[data-app="${name}"] .app-action button`)].map(button => button.getAttribute("aria-label") ?? "");
  const status = (name: string) => list.querySelector(`[data-app="${name}"] .app-status`)?.textContent ?? "";
  const press = (label: string) => { render(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); };
  return { dom, render, requests, labels, status, press };
}

test("guard: an install whose result row is unable to check sends no sign-in and offers Check again", async () => {
  const a = await openPanel([app("claude", "Claude Code", "missing")], "auth-unknown");
  try {
    a.press("Install: Claude Code");
    await settle(); a.render();
    assert.deepEqual(a.requests.filter(request => request.startsWith("agent-app-")), ["agent-app-install:claude"], "an install, and nothing after it");
    assert.deepEqual(a.labels("claude"), ["Check again: Claude Code"], "the row offers Check again and no Sign in");
  } finally { a.dom.window.close(); }
});

test("guard: a row that reads unable to check offers Check again, not Sign in, and Check again reads and sends no sign-in", async () => {
  const a = await openPanel([app("codex", "Codex", "auth-unknown")], "auth-unknown");
  try {
    assert.deepEqual(a.labels("codex"), ["Check again: Codex"]);
    assert.match(a.status("codex"), /couldn.t check whether you.re signed in/i);
    a.press("Check again: Codex");
    await settle();
    assert.deepEqual(a.requests.filter(request => request.startsWith("agent-app-")), [], "no install and no sign-in");
    assert.ok(a.requests.every(request => request.startsWith("agent-apps")), `only reads: ${a.requests.join(", ")}`);
  } finally { a.dom.window.close(); }
});

test("guard: an install whose result row reads signed out still goes on to sign in", async () => {
  const a = await openPanel([app("claude", "Claude Code", "missing")], "signed-out");
  try {
    a.press("Install: Claude Code");
    await settle();
    assert.deepEqual(a.requests.filter(request => request.startsWith("agent-app-")), ["agent-app-install:claude", "agent-app-sign-in:claude"], "an install, then the one sign-in");
  } finally { a.dom.window.close(); }
});
