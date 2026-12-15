import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// A sign-in whose reply finishes with the app still signed out, or with a sign-in state the service can't read, says so to a screen
// reader when the reply arrives, in the app owner's words, on the list and on the app's own detail alike. The row and the detail
// keep what they show today. A refusal and a sign-in that succeeds keep their own announcements. These cases drive the real panel
// class, bundled for a jsdom window, with every announcement recorded.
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

/** How the sign-in reply ends: refused, or finished with the app signed out, unreadable or signed in. */
type End = "refused" | "signed-out" | "auth-unknown" | "signed-in";

async function openPanel(initial: AgentApp[], end: End) {
  const listed = initial;
  const requests: string[] = [];
  const announced: string[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: (text: string) => { announced.push(text); },
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string }) {
      if (request.op === "agent-apps") { requests.push("agent-apps"); return reply({ apps: listed, management: "local" }); }
      requests.push(`${request.op}:${request.name}`);
      const found = listed.find(item => item.name === request.name)!;
      // An install of a missing app goes on to sign in: it reports the app installed and signed out.
      if (request.op === "agent-app-install") return reply({ app: { ...found, state: "signed-out", missing: [] } });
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
  /** The status line and the action's accessible name where a person reads them: the app's row, or its open detail. */
  const read = (name: string, where: "list" | "detail") => {
    const root = where === "list" ? list.querySelector<HTMLElement>(`[data-app="${name}"]`)! : detail.body;
    return { status: root.querySelector(".app-status")?.textContent ?? "", action: root.querySelector(".app-action button")?.getAttribute("aria-label") ?? null };
  };
  return { dom, doc, panel, render, read, announced, requests };
}

const signIn = (name: "codex" | "claude", state: AgentApp["state"] = "signed-out"): AgentApp => ({
  name, title: name === "codex" ? "Codex" : "Claude Code", maker: name === "codex" ? "OpenAI" : "Anthropic", state, version: "1.0.0",
  install: { source: name === "codex" ? "chatgpt.com" : "claude.ai" }, signIn: true, ...(state === "missing" ? { missing: [name] } : {}),
});

function reported(run: () => Promise<void>) {
  return async () => {
    try { await run(); } catch (error) {
      // A run's receipt keeps a line that starts with FAILED but not the assertion message, so the failing check is printed.
      console.log(`  FAILED: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      throw error;
    }
  };
}

type Case = { app: AgentApp; how: string; press: string; end: End; said: string; status: RegExp; action: string; red: boolean };
const CASES: Case[] = [];
for (const name of ["codex", "claude"] as const) {
  const title = name === "codex" ? "Codex" : "Claude Code";
  const routes: [string, AgentApp, string][] = [["Sign in", signIn(name), `Sign in: ${title}`]];
  if (name === "claude") routes.push(["Install, which goes on to sign in", signIn(name, "missing"), `Install: ${title}`]);
  for (const [how, app, press] of routes) {
    CASES.push(
      { app, how, press, end: "signed-out", said: `You’re still signed out of ${title}.`, status: /^Couldn’t sign in/, action: `Try again: ${title}`, red: true },
      { app, how, press, end: "auth-unknown", said: `Cotal couldn’t check whether you’re signed in to ${title}.`, status: /^Cotal couldn't check whether you're signed in\./, action: `Check again: ${title}`, red: true },
    );
  }
  CASES.push(
    { app: signIn(name), how: "Sign in", press: `Sign in: ${title}`, end: "refused", said: `${title} sign-in did not finish.`, status: /^Couldn’t sign in/, action: `Try again: ${title}`, red: false },
    { app: signIn(name), how: "Sign in", press: `Sign in: ${title}`, end: "signed-in", said: `${title} is ready.`, status: /^Signed in/, action: "", red: false },
  );
}

for (const c of CASES) for (const where of c.red ? ["list", "detail"] as const : ["list"] as const) {
  test(`${c.red ? "" : "control: "}${c.how} for ${c.app.title} ending ${c.end}, on ${where === "list" ? "the list" : "its own setup"}: the reply is announced in its own words, once, and the ${where === "list" ? "row" : "detail"} keeps what it shows`, reported(async () => {
    const a = await openPanel([c.app], c.end);
    try {
      if (where === "detail") { a.panel.open(c.app.name); a.render(); }
      const button = where === "list"
        ? a.doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${c.press}"]`)!
        : a.doc.querySelector<HTMLButtonElement>(`#app-detail-body .app-action button`)!;
      button.click(); await settle(); a.render();
      assert.equal(a.announced.at(-1), c.said, "the reply is announced in its own words");
      assert.equal(a.announced.filter(text => text === c.said).length, 1, "once");
      const shown = a.read(c.app.name, where);
      if (where === "list") assert.match(shown.status, c.status, "the row keeps its status");
      assert.equal(shown.action ?? "", c.action, "and its action");
      assert.deepEqual(a.requests.filter(request => request !== "agent-apps"), [
        ...(c.press.startsWith("Install") ? [`agent-app-install:${c.app.name}`] : []), `agent-app-sign-in:${c.app.name}`,
      ], "no request beyond the action itself");
    } finally { a.dom.window.close(); }
  }));
}
