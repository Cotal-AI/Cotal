import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// A sign-in whose reply finishes with a sign-in state the service can't read, while the person reads another app's setup, says so
// there in the one notice slot a failure uses: "Cotal couldn’t check whether you’re signed in to {title}." with one button that only
// opens that app's setup at its Check again. It is not a failure: no Try again and no retry. It takes no focus, and it goes when a
// later accepted list says the sign-in is no longer unknown, the app is gone or replaced, or the panel may only read; a list that
// still reads the same app unknown keeps it. These cases drive the real panel class, bundled for a jsdom window.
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
  let management = "local";
  const requests: string[] = [];
  const held: (() => void)[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string }) {
      if (request.op === "agent-apps") { requests.push("agent-apps"); return reply({ apps: listed, management }); }
      requests.push(`${request.op}:${request.name}`);
      await new Promise<void>(resolve => held.push(resolve));
      const found = listed.find(item => item.name === request.name)!;
      return reply({ app: { ...found, state: "auth-unknown" } });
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
    manage: (next: string) => { management = next; },
    list: (next: AgentApp[]) => { listed = next; },
    requests: () => [...requests],
    press: async (label: string) => { render(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); await settle(); render(); },
    release: async () => { held.splice(0).forEach(resolve => resolve()); await settle(); render(); },
  };
}

const opencode: AgentApp = { name: "opencode", title: "OpenCode", maker: "SST", state: "installed", version: "1.0.0", install: { source: "opencode.ai" } };
const signIn = (name: "codex" | "claude", extra: Partial<AgentApp> = {}): AgentApp => ({
  name, title: name === "codex" ? "Codex" : "Claude Code", maker: name === "codex" ? "OpenAI" : "Anthropic", state: "signed-out", version: "1.0.0",
  install: { source: name === "codex" ? "chatgpt.com" : "claude.ai" }, signIn: true, ...extra,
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

/** Sign in on the app's row, open OpenCode's setup while the sign-in is held, then let it finish unreadable. */
async function unknownElsewhere(app: AgentApp) {
  const a = await openPanel([opencode, app]);
  await a.press(`Sign in: ${app.title}`);
  a.panel.open("opencode"); a.render();
  const focused = a.doc.activeElement;
  const status = a.message.textContent;
  await a.release();
  return { a, focused, status };
}
const accepted = async (a: Awaited<ReturnType<typeof openPanel>>, next: AgentApp[]) => { a.list(next); await a.panel.load(); a.render(); };

for (const name of ["codex", "claude"] as const) {
  const app = signIn(name);
  const words = `Cotal couldn’t check whether you’re signed in to ${app.title}.`;

  test(`${app.title}'s sign-in finished unreadable while OpenCode's setup is open: one notice there, its button opens ${app.title}'s setup at Check again`, reported(async () => {
    const { a, focused, status } = await unknownElsewhere(app);
    try {
      const shown = a.notices();
      assert.equal(shown.length, 1, "one notice in the open detail");
      assert.equal(shown[0]!.nextElementSibling, a.detail.body, "the notice sits after the heading and before the body");
      const buttons = [...shown[0]!.querySelectorAll("button")];
      assert.equal(shown[0]!.textContent?.replace(buttons.map(b => b.textContent).join(""), "").trim(), words, "the notice's words");
      assert.deepEqual(buttons.map(b => b.textContent), [`Open ${app.title} setup`], "one button that opens the app's setup");
      assert.doesNotMatch(shown[0]!.textContent ?? "", /Try again|did not finish|still signed out/, "not a failure");
      assert.equal(shown[0]!.matches("[role=status], [aria-live]") || !!shown[0]!.querySelector("[role=status], [aria-live]"), false, "no live region");
      assert.equal(a.doc.activeElement, focused, "the notice takes no focus");
      assert.equal(a.message.textContent, status, "the panel's status line is left alone");
      const sent = a.requests().length;
      buttons[0]!.click(); await settle(); a.render();
      assert.equal(a.detail.title.textContent, app.title, "the app's setup opens");
      assert.equal(a.doc.activeElement, a.detail.title, "at its heading");
      assert.equal(a.detail.body.querySelector(".app-action button")?.getAttribute("aria-label"), `Check again: ${app.title}`, "with its Check again");
      assert.deepEqual(a.notices(), [], "the notice goes once the app's setup is open");
      assert.deepEqual(a.requests().slice(sent), [], "opening it sends nothing");
    } finally { a.dom.window.close(); }
  }));

  test(`${app.title}'s unknown notice on OpenCode's setup stays when a list still reads the same package unknown`, reported(async () => {
    const { a } = await unknownElsewhere(app);
    try {
      assert.equal(a.notices().length, 1, "the notice shows first");
      await accepted(a, [opencode, { ...app, state: "auth-unknown" }]);
      assert.equal(a.notices().length, 1, "the notice stays");
      assert.match(a.notices()[0]!.textContent ?? "", new RegExp(`signed in to ${app.title}\\.`));
    } finally { a.dom.window.close(); }
  }));

  const retirements: [string, AgentApp[], string][] = [
    [`a list that says ${app.title} is signed in`, [opencode, { ...app, state: "signed-in" }], "local"],
    [`a list that says ${app.title} is signed out`, [opencode, { ...app, state: "signed-out" }], "local"],
    [`a list that says ${app.title} is missing`, [opencode, { ...app, state: "missing", missing: [name] }], "local"],
    [`a list with another package under ${app.title}'s name`, [opencode, { ...app, state: "auth-unknown", package: `${name}-next` }], "local"],
    [`a list without ${app.title}`, [opencode], "local"],
    ["a list the panel may only read", [opencode, { ...app, state: "auth-unknown" }], "other-copy"],
  ];
  for (const [label, next, manage] of retirements) {
    test(`${app.title}'s unknown notice on OpenCode's setup goes on ${label}`, reported(async () => {
      const { a } = await unknownElsewhere(app);
      try {
        assert.equal(a.notices().length, 1, "the notice shows first");
        a.manage(manage);
        await accepted(a, next);
        assert.deepEqual(a.notices(), [], "the notice goes");
      } finally { a.dom.window.close(); }
    }));
  }

  test(`control: ${app.title}'s sign-in finished unreadable on its own setup shows no notice there`, reported(async () => {
    const a = await openPanel([opencode, app]);
    try {
      a.panel.open(name); a.render();
      a.detail.body.querySelector<HTMLButtonElement>(".app-action button")!.click(); await settle(); a.render();
      await a.release();
      assert.deepEqual(a.notices(), [], "its own setup says it already");
      assert.equal(a.detail.body.querySelector(".app-action button")?.getAttribute("aria-label"), `Check again: ${app.title}`);
    } finally { a.dom.window.close(); }
  }));
}
