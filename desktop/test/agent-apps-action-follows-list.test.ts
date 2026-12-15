import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// A plain list read can change an app's title, install source or package while its row or detail is on screen. The action
// button then belongs to the app as the newer list describes it: its name, its progress line and the one request it sends.
// These cases drive the real panel class, bundled for a jsdom window, against a stand-in service that records every request
// and holds each action so its progress line can be read.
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

async function openPanel(initial: AgentApp[]) {
  let listed = initial;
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
      return reply({ app: { ...found, state: request.op === "agent-app-install" ? "installed" : "signed-in" } });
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
  /** The action button where a person sees it: in the app's row, or in its open detail. */
  const action = (name: string, where: "list" | "detail") => (where === "list"
    ? list.querySelector<HTMLButtonElement>(`[data-app="${name}"] .app-action button`)
    : detail.body.querySelector<HTMLButtonElement>(".app-action button"))!;
  return {
    dom, doc, panel, render, action,
    list: (next: AgentApp[]) => { listed = next; },
    progress: () => [...doc.querySelectorAll("[data-action-progress]")].map(line => line.textContent),
    sent: () => [...requests],
    release: async () => { held.splice(0).forEach(resolve => resolve()); await settle(); },
  };
}

type Change = "source" | "title" | "package" | "maker";
const official = (name: string, title: string, maker: string, source: string, state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({
  name, title, maker, state, install: { source }, ...(state === "missing" ? { missing: [name === "hermes" ? "uv" : name] } : { version: "1.0.0" }),
  ...(name === "codex" || name === "claude" ? { signIn: true } : {}), ...extra,
} as AgentApp);

/** One case: the app before, the app the newer list describes, which button is pressed, and what it must say and send. */
const CASES: { name: string; change: Change; before: AgentApp; after: AgentApp; label: string; line: string; request: string; red: boolean }[] = [
  { name: "jcode", change: "source", before: official("jcode", "Jcode", "Jeremy Huang", "jcode.sh", "missing"), after: official("jcode", "Jcode", "Jeremy Huang", "new.example", "missing"),
    label: "Install: Jcode", line: "Installing Jcode from new.example…", request: "agent-app-install:jcode", red: true },
  { name: "jcode", change: "title", before: official("jcode", "Jcode", "Jeremy Huang", "jcode.sh", "missing"), after: official("jcode", "Jcode Next", "Jeremy Huang", "jcode.sh", "missing"),
    label: "Install: Jcode Next", line: "Installing Jcode Next from jcode.sh…", request: "agent-app-install:jcode", red: true },
  { name: "hermes", change: "package", before: official("hermes", "Hermes", "Nous Research", "astral.sh", "missing"),
    after: official("hermes", "Hermes", "Nous Research", "astral.sh", "missing", { package: "hermes-agent", missing: ["hermes"] }),
    label: "Install: Hermes", line: "Installing Hermes from astral.sh…", request: "agent-app-install:hermes", red: false },
  { name: "codex", change: "title", before: official("codex", "Codex", "OpenAI", "chatgpt.com", "signed-out"), after: official("codex", "Codex CLI", "OpenAI", "chatgpt.com", "signed-out"),
    label: "Sign in: Codex CLI", line: "Sign in to Codex CLI in your browser.", request: "agent-app-sign-in:codex", red: true },
  { name: "claude", change: "title", before: official("claude", "Claude Code", "Anthropic", "claude.ai", "signed-out"), after: official("claude", "Claude Code Next", "Anthropic", "claude.ai", "signed-out"),
    label: "Sign in: Claude Code Next", line: "Sign in to Claude Code Next in your browser.", request: "agent-app-sign-in:claude", red: true },
  { name: "jcode", change: "maker", before: official("jcode", "Jcode", "Jeremy Huang", "jcode.sh", "missing"), after: official("jcode", "Jcode", "Jcode Labs", "jcode.sh", "missing"),
    label: "Install: Jcode", line: "Installing Jcode from jcode.sh…", request: "agent-app-install:jcode", red: false },
  { name: "codex", change: "maker", before: official("codex", "Codex", "OpenAI", "chatgpt.com", "signed-out"), after: official("codex", "Codex", "OpenAI Labs", "chatgpt.com", "signed-out"),
    label: "Sign in: Codex", line: "Sign in to Codex in your browser.", request: "agent-app-sign-in:codex", red: false },
];

for (const c of CASES) for (const where of ["list", "detail"] as const) {
  test(`${c.red ? "" : "control: "}${c.name}'s ${c.change} changes on a plain read while its action has focus in the ${where}: the button names and acts for the newer app, keeps focus and sends one request`, async () => {
    const { dom, doc, panel, render, action, list, progress, sent, release } = await openPanel([c.before]);
    try {
      if (where === "detail") { panel.open(c.name); render(); }
      action(c.name, where).focus();
      list([c.after]);
      await panel.load();
      render();
      const button = action(c.name, where);
      assert.equal(doc.activeElement, button, "focus stays on the action");
      assert.equal(button.getAttribute("aria-label"), c.label, "the button names the app as the newer list describes it");
      const before = sent().length;
      button.click();
      await settle();
      assert.deepEqual(progress(), [c.line], "the progress line describes the newer app");
      assert.deepEqual(sent().slice(before), [c.request], "one request");
      await release();
    } finally { await release(); dom.window.close(); }
  });
}
