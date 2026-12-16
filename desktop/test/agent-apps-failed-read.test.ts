import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// A failed install or sign-in offers Try again until a list Cotal accepts shows that what it tried has happened since; the
// row then reads that list. These cases drive the real panel class, bundled for a jsdom window, against a stand-in service
// that fails the first install or sign-in and records every request, so a stale Try again is seen to send nothing.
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

const app = (name: "codex" | "jcode" | "pi", state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({
  name, title: name === "codex" ? "Codex" : name === "jcode" ? "Jcode" : "pi", maker: "Maker", state, install: { source: `${name}.example` },
  ...(name === "codex" ? { signIn: true } : {}), ...(state === "missing" ? { missing: [name] } : { version: "1.0.0" }), ...extra,
} as AgentApp);
const later = () => new Promise<void>(resolve => setImmediate(resolve));

/** The panel over a service that refuses the first install and the first sign-in, lists `initial` until a case changes
 *  it, and can hold one list read until the case releases it. */
async function openPanel(initial: AgentApp[]) {
  let listed = initial;
  const requests: string[] = [];
  let holdRead = false;
  const held: Array<() => void> = [];
  let refusedInstall = false, refusedSignIn = false;
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const refusal = (message: string) => ({ v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message } });
  const host = {
    platform: () => "linux",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; refresh?: boolean; replace?: boolean }) {
      requests.push(request.op === "agent-apps" ? `agent-apps${request.refresh ? ":refresh" : ""}` : `${request.op}:${request.name}${request.replace ? ":replace" : ""}`);
      if (request.op === "agent-apps") {
        const answer = reply({ apps: listed, management: "local" });
        if (!holdRead) return answer;
        holdRead = false;
        return new Promise(resolve => held.push(() => resolve(answer)));
      }
      const found = listed.find(item => item.name === request.name)!;
      // The replacement verification of a pending Codex update ends signed out, with the update no longer pending.
      if (request.op === "agent-app-install" && request.replace) return reply({ app: { ...found, state: "signed-out", version: "0.174.0", missing: undefined, pendingCodexUpdate: undefined } });
      if (request.op === "agent-app-install") {
        if (!refusedInstall) { refusedInstall = true; return refusal("the installer stopped with exit code 1"); }
        return reply({ app: { ...found, state: "installed", version: "1.0.0", missing: undefined } });
      }
      if (request.op === "agent-app-sign-in") {
        if (!refusedSignIn) { refusedSignIn = true; return refusal("The sign-in did not finish."); }
        return reply({ app: { ...found, state: "signed-in" } });
      }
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
  /** One row as a person sees it: its status sentence and the enabled buttons beside it. */
  const view = (name: string) => {
    panel.renderPanel(list, message, refresh, detail, listParts);
    const li = list.querySelector(`[data-app="${name}"]`)!;
    const buttons = [...li.querySelectorAll<HTMLButtonElement>(".app-action button")].filter(button => !button.disabled);
    return { status: li.querySelector(".app-status")?.textContent ?? "", actions: buttons.map(button => button.textContent) };
  };
  /** The enabled action button with this text in one row, as a person would press it. */
  const actionButton = (name: string, label: string) => {
    view(name);
    return [...list.querySelectorAll<HTMLButtonElement>(`[data-app="${name}"] .app-action button`)].find(item => item.textContent === label && !item.disabled);
  };
  return {
    dom, panel, view, actionButton,
    list: (next: AgentApp[]) => { listed = next; },
    holdNextRead: () => { holdRead = true; },
    releaseRead: () => held.shift()!(),
    sent: () => [...requests],
  };
}

/** Wait for anything a click or a read started to finish. */
const settle = async () => { for (let i = 0; i < 25; i++) await later(); };

// Window focus and reopening the tab both send this plain read: load() with no refresh.
for (const [label, start, failed, action, done] of [
  ["a failed sign-in, Codex now signed in", app("codex", "signed-out"), "Couldn’t sign in: The sign-in did not finish.", "signIn", app("codex", "signed-in")],
  ["a failed install, Jcode now installed", app("jcode", "missing"), "Couldn’t install: The installer stopped with exit code 1", "install", app("jcode", "installed")],
] as const) {
  test(`after ${label}, a plain read shows it as it is and offers no Try again`, async () => {
    const { dom, panel, view, list, sent } = await openPanel([start]);
    try {
      await panel[action](start.name);
      assert.deepEqual(view(start.name), { status: failed, actions: ["Try again"] }, "the failure shows at once");
      list([done]);
      await panel.load();
      const before = sent().length;
      const row = view(start.name);
      assert.ok(!row.actions.includes("Try again"), `no stale Try again: ${JSON.stringify(row)}`);
      assert.deepEqual(row, { status: done.name === "codex" ? "Signed in · version 1.0.0" : "Installed · version 1.0.0", actions: [] });
      await settle();
      assert.deepEqual(sent().slice(before), [], "nothing is sent by itself");
    } finally { dom.window.close(); }
  });
}

// A changed prerequisite is read the same way. A failed sign-in to an app the next list says is missing offers Install,
// not a second sign-in; a failed install of an app that now needs something else installed first does not offer the same
// install again.
test("after a failed sign-in, a plain read that says Codex is missing offers Install, not a sign-in", async () => {
  const { dom, panel, view, list, sent } = await openPanel([app("codex", "signed-out")]);
  try {
    await panel.signIn("codex");
    list([app("codex", "missing")]);
    await panel.load();
    const before = sent().length;
    assert.deepEqual(view("codex"), { status: "Not installed · installs from codex.example", actions: ["Install"] });
    await settle();
    assert.deepEqual(sent().slice(before), [], "nothing is sent by itself");
  } finally { dom.window.close(); }
});

test("after a failed install, a plain read that says pi now needs node first offers no repeat install", async () => {
  const { dom, panel, view, list } = await openPanel([app("pi", "missing")]);
  try {
    await panel.install("pi");
    list([app("pi", "missing", { install: { source: "pi.example", needs: ["node"] } })]);
    await panel.load();
    assert.deepEqual(view("pi"), { status: "Needs node installed first", actions: [] });
  } finally { dom.window.close(); }
});

// A Codex update still to verify supersedes an ordinary failure: the row offers the verification's Try again, nothing runs by
// itself, and one press sends one replacement verification, never the ordinary install or sign-in that failed.
const FOLDER = "/home/test/.local/share/codex/bin";
for (const [label, start, action] of [
  ["a failed install, Codex missing with an update to verify", app("codex", "missing"), "install"],
  ["a failed sign-in, Codex signed out with an update to verify", app("codex", "signed-out"), "signIn"],
] as const) {
  test(`after ${label}, a plain read offers the verification's Try again and one press sends one verification`, async () => {
    const { dom, panel, view, actionButton, list, sent } = await openPanel([start]);
    try {
      await panel[action]("codex");
      list([{ ...start, pendingCodexUpdate: FOLDER }]);
      await panel.load();
      const before = sent().length;
      assert.deepEqual(view("codex"), { status: "Finish verifying the Codex update.", actions: ["Try again"] });
      await settle();
      assert.deepEqual(sent().slice(before), [], "nothing runs by itself");
      const button = actionButton("codex", "Try again");
      assert.ok(button, "Try again is offered");
      button.click();
      await settle();
      assert.deepEqual(sent().slice(before), ["agent-app-install:codex:replace"], "exactly one replacement verification, no ordinary install or sign-in");
    } finally { dom.window.close(); }
  });
}

// Guards, green before the change.
test("guard: a failed sign-in stays when the next list still says signed out, and Try again sends one sign-in", async () => {
  const { dom, panel, view, actionButton, list, sent } = await openPanel([app("codex", "signed-out")]);
  try {
    await panel.signIn("codex");
    list([app("codex", "signed-out")]);
    await panel.load();
    assert.deepEqual(view("codex").actions, ["Try again"], "the genuine failure keeps its Try again");
    const before = sent().length;
    actionButton("codex", "Try again")!.click();
    await settle();
    assert.deepEqual(sent().slice(before), ["agent-app-sign-in:codex"], "one press, one sign-in");
  } finally { dom.window.close(); }
});

test("guard: a failed install stays when the next list still says missing", async () => {
  const { dom, panel, view, list } = await openPanel([app("jcode", "missing")]);
  try {
    await panel.install("jcode");
    list([app("jcode", "missing")]);
    await panel.load();
    assert.deepEqual(view("jcode").actions, ["Try again"]);
  } finally { dom.window.close(); }
});

test("guard: another app's success does not clear a failure", async () => {
  const { dom, panel, view, list } = await openPanel([app("jcode", "missing"), app("pi", "missing")]);
  try {
    await panel.install("jcode");
    list([app("jcode", "missing"), app("pi", "installed")]);
    await panel.load();
    assert.deepEqual(view("jcode").actions, ["Try again"], "only the failed app's own success counts");
  } finally { dom.window.close(); }
});

test("guard: a failed sign-in stays when the next list cannot tell whether Codex is signed in", async () => {
  const { dom, panel, view, list } = await openPanel([app("codex", "signed-out")]);
  try {
    await panel.signIn("codex");
    list([app("codex", "auth-unknown")]);
    await panel.load();
    assert.deepEqual(view("codex").actions, ["Try again"], "an unknown sign-in is not a met goal");
  } finally { dom.window.close(); }
});

test("guard: a read that started before the failure and arrives after it does not change the row", async () => {
  const { dom, panel, view, list, holdNextRead, releaseRead } = await openPanel([app("codex", "signed-out")]);
  try {
    holdNextRead();
    list([app("codex", "signed-in")]);
    const read = panel.load();
    await settle();
    await panel.signIn("codex");
    releaseRead();
    await read;
    assert.deepEqual(view("codex").actions, ["Try again"], "the superseded read is ignored");
  } finally { dom.window.close(); }
});
