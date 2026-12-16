import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// A finished Codex update shows its result until the next list Cotal accepts; after that the row reads what the list says.
// These cases drive the real panel class, bundled for a jsdom window, against a stand-in service on simulated Windows that
// answers each request once and counts them, so a recovery button is seen to act once and nothing is replayed by itself.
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

const FOLDER = "C:\\Users\\Test\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin";
const codex = (state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({
  name: "codex", title: "Codex", maker: "OpenAI", state, signIn: true, install: { source: "chatgpt.com" },
  ...(state === "missing" ? { missing: ["codex"] } : { version: "0.174.0" }), ...extra,
} as AgentApp);
const later = () => new Promise<void>(resolve => setImmediate(resolve));

/** The panel on Windows with one Codex row. Install answers that an older standalone Codex blocks it; Update replaces it and
 *  answers with `updated`. A list read answers with whatever the case has listed at that moment, or is held until released. */
async function openPanel(initial: AgentApp, updated: AgentApp = codex("signed-out", { selectedByUpdate: true })) {
  let listed: AgentApp[] = [initial];
  const requests: string[] = [];
  let holdRead = false;
  const held: Array<() => void> = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "win32",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; replace?: boolean; refresh?: boolean }) {
      requests.push(request.op === "agent-apps" ? `agent-apps${request.refresh ? ":refresh" : ""}` : `${request.op}:${request.name}${request.replace ? ":replace" : ""}`);
      if (request.op === "agent-apps") {
        const answer = reply({ apps: listed, management: "local" });
        if (!holdRead) return answer;
        holdRead = false;
        return new Promise(resolve => held.push(() => resolve(answer)));
      }
      if (request.op === "agent-app-install" && request.replace) return reply({ app: updated });
      if (request.op === "agent-app-install") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "An older standalone Codex installation blocks setup.", native: { code: "CODEX_REPLACE_REQUIRED", detail: { folder: FOLDER } } } };
      if (request.op === "agent-app-sign-in") return reply({ app: codex("signed-in") });
      throw new Error(`unexpected request ${request.op}`);
    },
  };
  const dom = new JSDOM(PANEL, { runScripts: "outside-only", url: "http://localhost" });
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke() { throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const { list, message, refresh, detail, listParts } = panelParts(doc);
  await panel.load();
  /** The Codex row as a person sees it: its status sentence and the enabled buttons beside it. */
  const view = () => {
    panel.renderPanel(list, message, refresh, detail, listParts);
    const li = list.querySelector('[data-app="codex"]')!;
    const buttons = [...li.querySelectorAll<HTMLButtonElement>(".app-action button")].filter(button => !button.disabled);
    return { status: li.querySelector(".app-status")?.textContent ?? "", actions: buttons.map(button => button.textContent) };
  };
  /** Press the row's button with this text, as a person does, and let what it starts finish. */
  const press = async (label: string) => {
    view();
    const button = [...list.querySelectorAll<HTMLButtonElement>('[data-app="codex"] .app-action button')].find(item => item.textContent === label);
    assert.ok(button && !button.disabled, `${label} is offered`);
    button.click();
    for (let i = 0; i < 25; i++) await later();
  };
  /** Install, which the service blocks, then Update, which replaces the older copy: the row reports Codex is installed. */
  const finishUpdate = async () => {
    await panel.install("codex");
    await panel.install("codex", true);
    assert.equal(view().status, "Codex is installed", "the update reports its result at once");
  };
  return {
    dom, panel, view, press, finishUpdate,
    list: (next: AgentApp) => { listed = [next]; },
    holdNextRead: () => { holdRead = true; },
    releaseRead: () => held.shift()!(),
    sent: () => [...requests],
  };
}

// Window focus and reopening the tab both send this plain read: load() with no refresh.
test("after a plain read, a missing Codex shows Install, not the earlier update's result", async () => {
  const { dom, panel, view, finishUpdate, list } = await openPanel(codex("missing"));
  try {
    await finishUpdate();
    list(codex("missing"));
    await panel.load();
    assert.deepEqual(view(), { status: "Not installed · installs from chatgpt.com", actions: ["Install"] }, "the new list decides the row");
  } finally { dom.window.close(); }
});

test("after a plain read, a Codex whose sign-in cannot be checked shows the row's Check again", async () => {
  const { dom, panel, view, finishUpdate, list } = await openPanel(codex("missing"));
  try {
    await finishUpdate();
    list(codex("auth-unknown"));
    await panel.load();
    assert.deepEqual(view(), { status: "Cotal couldn't check whether you're signed in.", actions: ["Check again"] });
  } finally { dom.window.close(); }
});

test("after a plain read, a Codex update still to verify shows Try again, not Sign in", async () => {
  const { dom, panel, view, finishUpdate, list } = await openPanel(codex("missing"));
  try {
    await finishUpdate();
    list(codex("signed-out", { pendingCodexUpdate: FOLDER }));
    await panel.load();
    assert.deepEqual(view(), { status: "Finish verifying the Codex update.", actions: ["Try again"] });
  } finally { dom.window.close(); }
});

test("that Try again acts once, sends one verification and nothing after it by itself", async () => {
  const { dom, panel, view, press, finishUpdate, list, sent } = await openPanel(codex("missing"), codex("signed-out", { selectedByUpdate: true }));
  try {
    await finishUpdate();
    list(codex("signed-out", { pendingCodexUpdate: FOLDER }));
    await panel.load();
    const before = sent().length;
    for (let i = 0; i < 25; i++) await later();
    view();
    assert.deepEqual(sent().slice(before), [], "nothing is sent while the button waits for a press");
    await press("Try again");
    assert.deepEqual(sent().slice(before), ["agent-app-install:codex:replace"], "one verification, and no read, sign-in or second replace started by itself");
    assert.equal(view().status, "Codex is installed");
  } finally { dom.window.close(); }
});

// Guards, green before the change.
test("guard: the update's result shows at once, before any list is read", async () => {
  const { dom, view, finishUpdate } = await openPanel(codex("missing"));
  try {
    await finishUpdate();
    assert.deepEqual(view(), { status: "Codex is installed", actions: ["Sign in"] });
  } finally { dom.window.close(); }
});

test("guard: a read that started before the update and arrives after it does not change the row", async () => {
  const { dom, panel, view, finishUpdate, list, holdNextRead, releaseRead } = await openPanel(codex("missing"));
  try {
    await panel.install("codex");
    holdNextRead();
    const read = panel.load();
    for (let i = 0; i < 25; i++) await later();
    await panel.install("codex", true);
    list(codex("missing"));
    releaseRead();
    await read;
    assert.deepEqual(view(), { status: "Codex is installed", actions: ["Sign in"] }, "the superseded read is ignored");
  } finally { dom.window.close(); }
});

test("guard: a read that keeps an earlier update's recovery leaves that recovery on the row", async () => {
  const { dom, panel, view, list } = await openPanel(codex("missing"));
  try {
    await panel.install("codex");
    assert.deepEqual(view().actions, ["Update Codex"], "the replace-required recovery is offered");
    list(codex("missing"));
    await panel.load();
    assert.deepEqual(view().actions, ["Update Codex"], "a plain read keeps the recovery");
  } finally { dom.window.close(); }
});
