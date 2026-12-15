import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// An ordinary failed install or sign-in belongs to the app it was tried on. When an accepted plain list no longer has that app,
// or lists it with another package under the same name, the failure and its Try again go: the row and the detail read the app the
// list now describes. The same package keeps its failure and its Try again, and a sign-in whose state the service can't read keeps
// its failed sign-in only while it is still the same app. These cases drive the real panel class, bundled for a jsdom window.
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
  let failing = true;
  const requests: string[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string }) {
      if (request.op === "agent-apps") { requests.push("agent-apps"); return reply({ apps: listed, management: "local" }); }
      requests.push(`${request.op}:${request.name}`);
      if (failing) return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } };
      return reply({ app: listed.find(item => item.name === request.name)! });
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
  return {
    dom, panel, render, read, doc,
    list: (next: AgentApp[]) => { listed = next; },
    succeed: () => { failing = false; },
    press: async (label: string) => { render(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); await settle(); render(); },
    sent: () => [...requests],
  };
}

const pi: AgentApp = { name: "pi", title: "pi", maker: "Mario Zechner", state: "installed", version: "1.0.0", install: { source: "pi.example" } };
const jcode = (extra: Partial<AgentApp> = {}): AgentApp => ({ name: "jcode", title: "Jcode", maker: "Jeremy Huang", state: "missing", missing: ["jcode"], install: { source: "jcode.sh" }, ...extra });
const signIn = (name: "codex" | "claude", extra: Partial<AgentApp> = {}): AgentApp => ({
  name, title: name === "codex" ? "Codex" : "Claude Code", maker: name === "codex" ? "OpenAI" : "Anthropic", state: "signed-out", version: "1.0.0",
  install: { source: name === "codex" ? "chatgpt.com" : "claude.ai" }, signIn: true, ...extra,
});

type Case = { name: string; title: string; press: string; before: AgentApp; then: (AgentApp | "absent")[]; status: RegExp; action: string; red: boolean; why: string };
const CASES: Case[] = [];
for (const [label, before, replacement] of [
  ["Jcode install", jcode(), jcode({ package: "jcode-next" })],
  ["Codex sign-in", signIn("codex"), signIn("codex", { package: "codex-next" })],
  ["Claude Code sign-in", signIn("claude"), signIn("claude", { package: "claude-next" })],
] as const) {
  const install = before.name === "jcode";
  const press = `${install ? "Install" : "Sign in"}: ${before.title}`;
  const fresh = { status: install ? /^Not installed/ : /not signed in$/, action: press };
  CASES.push(
    { name: before.name, title: before.title, press, before, then: [replacement], ...fresh, red: true, why: `${label} failed, then a list with another package under the same name` },
    { name: before.name, title: before.title, press, before, then: ["absent", before], ...fresh, red: true, why: `${label} failed, then a list without the app, then the same app again` },
    { name: before.name, title: before.title, press, before, then: ["absent", replacement], ...fresh, red: true, why: `${label} failed, then a list without the app, then another package under the same name` },
    { name: before.name, title: before.title, press, before, then: [before], status: /^Couldn’t/, action: `Try again: ${before.title}`, red: false, why: `${label} failed, then the same package again: the failure and Try again stay` },
  );
  if (!install) CASES.push(
    { name: before.name, title: before.title, press, before, then: [{ ...replacement, state: "auth-unknown" }], status: /^Cotal couldn't check whether you're signed in/, action: `Check again: ${before.title}`, red: true,
      why: `${label} failed, then another package under the same name whose sign-in can't be read: Check again, not the old Try again` },
    { name: before.name, title: before.title, press, before, then: [{ ...before, state: "auth-unknown" }], status: /^Couldn’t sign in/, action: `Try again: ${before.title}`, red: false,
      why: `${label} failed, then the same package whose sign-in can't be read: the failed sign-in and Try again stay` },
  );
}

for (const c of CASES) for (const where of ["list", "detail"] as const) {
  test(`${c.red ? "" : "control: "}${c.why}, in the ${where}`, async () => {
    const a = await openPanel([pi, c.before]);
    try {
      await a.press(c.press);
      assert.match(a.read(c.name, "list").status, /^Couldn’t/, "the failure shows first");
      a.succeed();
      for (const step of c.then) {
        a.list(step === "absent" ? [pi] : [pi, step]);
        await a.panel.load();
        a.render();
      }
      if (where === "detail") { a.panel.open(c.name); a.render(); }
      const shown = a.read(c.name, where);
      // The detail shows the row's sentence only for an action, a source or a blocker, so it is read for the failure alone there.
      if (c.red) assert.doesNotMatch(shown.status, /^Couldn’t/, "no failure from the app that was tried");
      else assert.match(shown.status, /^Couldn’t/, "the failure stays with the app it was tried on");
      if (where === "list") assert.match(shown.status, c.status, "the row reads the app the list now describes");
      assert.equal(shown.action, c.action, "the action belongs to the app the list now describes");
      assert.deepEqual(a.sent().filter(request => request !== "agent-apps"), [`${c.press.startsWith("Install") ? "agent-app-install" : "agent-app-sign-in"}:${c.name}`], "one request, the failed one, and nothing since");
    } finally { a.dom.window.close(); }
  });
}
