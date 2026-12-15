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

/** How the held action ends: refused by the service, a finished sign-in that reports the app signed out or unreadable, or an
 *  install that succeeds signed out while the service can't yet confirm it can use the app, so it goes on to sign in. */
type End = "refused" | "signed-out" | "auth-unknown" | "installed-pending";

async function openPanel(initial: AgentApp[]) {
  let listed = initial;
  let management = "local";
  let end: End = "refused";
  const ends: Record<string, End> = {};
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
      const how = ends[request.op] ?? end;
      if (how === "refused") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } };
      if (how === "installed-pending") return reply({ app: { ...found, state: "signed-out", missing: [] }, serviceRefresh: { state: "pending", reason: "unconfirmed" } });
      return reply({ app: { ...found, state: how } });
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
    endOpAs: (op: string, next: End) => { ends[op] = next; },
    manage: (next: string) => { management = next; },
    list: (next: AgentApp[]) => { listed = next; },
    requests: () => [...requests],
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
      assert.equal(shown[0]!.matches("[role=status], [aria-live]"), false, "the notice itself is no live region");
      assert.equal(a.doc.activeElement, focused, "the notice takes no focus");
      assert.equal(a.message.textContent, status, "the panel's status line is left alone");
      const sent = a.requests().length;
      buttons[0]!.click(); await settle(); a.render();
      assert.equal(a.detail.title.textContent, c.app.title, "the failed app's setup opens");
      assert.equal(a.doc.activeElement, a.detail.title, "at its heading");
      assert.equal(a.detail.body.querySelector(".app-action button")?.getAttribute("aria-label"), `Try again: ${c.app.title}`, "with its Try again");
      assert.deepEqual(a.notices(), [], "the notice goes once the failed app's setup is open");
      assert.deepEqual(a.requests().slice(sent), [], "opening it sends nothing: no retry and no read");
    } finally { a.dom.window.close(); }
  }));
  test(`guard: ${c.label} while OpenCode's setup is open, then Back and OpenCode again: no notice comes back`, reported(async () => {
    const { a } = await failElsewhere(c);
    try {
      assert.equal(a.notices().length, 1, "the notice shows first");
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
      assert.equal(a.notices().some(node => [...node.querySelectorAll("button")].some(button => /Try again/.test(button.textContent ?? ""))), false, "no Try again in a notice");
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

// The notice's life, each case starting from a notice that is really shown: what keeps it, what retires it, and where focus goes.
const third: AgentApp = { name: "pi", title: "pi", maker: "Mario Zechner", state: "missing", missing: ["pi"], install: { source: "pi.example" } };
async function noticeOnOpenCode() {
  const a = await openPanel([opencode, jcode, third]);
  await a.press("Install: Jcode");
  a.panel.open("opencode"); a.render();
  await a.release();
  assert.equal(a.notices().length, 1, "the notice shows first");
  return a;
}
const accepted = async (a: Awaited<ReturnType<typeof openPanel>>, next: AgentApp[]) => { a.list(next); await a.panel.load(); a.render(); };

test("an unchanged plain list keeps the notice while the failure still stands", reported(async () => {
  const a = await noticeOnOpenCode();
  try {
    await accepted(a, [opencode, jcode, third]);
    assert.equal(a.notices().length, 1, "the notice stays");
    assert.match(a.notices()[0]!.textContent ?? "", /Cotal couldn’t install Jcode\./);
  } finally { a.dom.window.close(); }
}));

const retirements: [string, AgentApp[], string][] = [
  ["a list that says Jcode is now installed", [opencode, { ...jcode, state: "installed", version: "1.0.0", missing: [] }, third], "local"],
  ["a list without Jcode", [opencode, third], "local"],
  ["a list with another package under Jcode's name", [opencode, { ...jcode, package: "jcode-next" }, third], "local"],
  ["a list the panel may only read", [opencode, jcode, third], "other-copy"],
];
for (const [label, next, manage] of retirements) {
  test(`${label} retires the notice`, reported(async () => {
    const a = await noticeOnOpenCode();
    try {
      a.manage(manage);
      await accepted(a, next);
      assert.deepEqual(a.notices(), [], "the notice goes");
    } finally { a.dom.window.close(); }
  }));
}

test("leaving Agent apps retires the notice, and it does not come back", reported(async () => {
  const a = await noticeOnOpenCode();
  try {
    a.panel.leave(); a.render();
    a.panel.open("opencode"); a.render();
    assert.deepEqual(a.notices(), [], "no notice on return");
  } finally { a.dom.window.close(); }
}));

test("opening another app's setup retires the notice", reported(async () => {
  const a = await noticeOnOpenCode();
  try {
    a.panel.open("pi"); a.render();
    assert.deepEqual(a.notices(), [], "no notice on the next setup");
  } finally { a.dom.window.close(); }
}));

test("starting another action retires the notice", reported(async () => {
  const a = await openPanel([opencode, jcode, third]);
  try {
    await a.press("Install: Jcode");
    a.panel.open("pi"); a.render();
    await a.release();
    assert.equal(a.notices().length, 1, "the notice shows first");
    a.detail.body.querySelector<HTMLButtonElement>(".app-action button")!.click(); await settle(); a.render();
    assert.deepEqual(a.notices(), [], "the notice goes when pi's install starts");
    await a.release();
  } finally { a.dom.window.close(); }
}));

test("a notice that goes while it has focus returns focus to the visible heading", reported(async () => {
  const a = await noticeOnOpenCode();
  try {
    a.notices()[0]!.querySelector<HTMLButtonElement>("button")!.focus();
    await accepted(a, [opencode, { ...jcode, state: "installed", version: "1.0.0", missing: [] }, third]);
    assert.deepEqual(a.notices(), [], "the notice goes");
    assert.equal(a.doc.activeElement, a.detail.title, "focus is on OpenCode's heading");
  } finally { a.dom.window.close(); }
}));

test("control: a notice that goes while focus is elsewhere leaves focus where it is", reported(async () => {
  const a = await noticeOnOpenCode();
  try {
    const back = a.doc.getElementById("app-detail-back") as HTMLButtonElement;
    back.focus();
    await accepted(a, [opencode, { ...jcode, state: "installed", version: "1.0.0", missing: [] }, third]);
    assert.deepEqual(a.notices(), [], "the notice goes");
    assert.equal(a.doc.activeElement, back, "focus stays on Back");
  } finally { a.dom.window.close(); }
}));

test("Claude Code installed with service advice, then its sign-in refused on OpenCode's setup: the notice, and the advice stays", reported(async () => {
  const claude = { ...signIn("claude"), state: "missing" as const, missing: ["claude"] };
  const a = await openPanel([opencode, claude]);
  try {
    a.endOpAs("agent-app-install", "installed-pending");
    a.endOpAs("agent-app-sign-in", "refused");
    await a.press("Install: Claude Code");
    await a.release();
    a.panel.open("opencode"); a.render();
    await a.release();
    assert.equal(a.notices().length, 1, "the notice shows first");
    assert.match(a.notices()[0]!.textContent ?? "", /Claude Code sign-in did not finish\./);
    assert.equal(a.message.textContent, "Claude Code is installed. Cotal couldn't confirm that the background service can use it. Choose Check again.", "the service advice stays");
    assert.deepEqual(a.actions(), ["agent-app-install:claude", "agent-app-sign-in:claude"], "nothing more is sent");
  } finally { a.dom.window.close(); }
}));

// A signed-out notice says what the app reads now: when a later list says the same app's sign-in can't be read, the failed sign-in and
// its Try again stay on the app's own row, but the notice no longer claims it is signed out.
for (const name of ["codex", "claude"] as const) {
  const app = signIn(name);
  test(`${app.title}'s sign-in finished still signed out on OpenCode's setup, then the same app reads unreadable: the signed-out notice goes`, reported(async () => {
    const { a } = await failElsewhere({ app, press: `Sign in: ${app.title}`, end: "signed-out" });
    try {
      assert.equal(a.notices().length, 1, "the notice shows first");
      const sent = a.requests().length;
      await accepted(a, [opencode, { ...app, state: "auth-unknown" }]);
      assert.deepEqual(a.notices(), [], "no signed-out notice once the app no longer reads signed out");
      assert.deepEqual(a.requests().slice(sent), ["agent-apps"], "only the list was read");
      a.panel.open(name); a.render();
      assert.equal(a.detail.body.querySelector(".app-action button")?.getAttribute("aria-label"), `Try again: ${app.title}`, "the app's own failed sign-in stays");
    } finally { a.dom.window.close(); }
  }));
}

// A plain list that renames only the failed app (same name and package) while the notice's button has focus: the notice names the
// app as now titled, focus stays on its button, and pressing it opens the renamed app's setup. Nothing else is sent. The same
// list with the title unchanged is the control.
const renameCases: { label: string; app: AgentApp; press: string; end: End; renamed: string; notice: string }[] = [
  { label: "Jcode's install refused", app: jcode, press: "Install: Jcode", end: "refused", renamed: "Jcode Next", notice: "Cotal couldn’t install Jcode Next." },
  { label: "Codex's sign-in refused", app: signIn("codex"), press: "Sign in: Codex", end: "refused", renamed: "Codex CLI", notice: "Codex CLI sign-in did not finish." },
  { label: "Hermes's official uv install refused", app: hermesUv, press: "Install: Hermes", end: "refused", renamed: "Hermes Agent", notice: "Cotal couldn’t install uv for Hermes." },
];
for (const c of renameCases) for (const renamed of [true, false]) {
  test(`${renamed ? "" : "control: "}${c.label} on OpenCode's setup, its button focused, then a plain list ${renamed ? `renaming it ${c.renamed}` : "with nothing changed"}: the notice and its button follow, focus stays, and Enter opens it`, reported(async () => {
    const { a } = await failElsewhere(c);
    try {
      assert.equal(a.notices().length, 1, "the notice shows first");
      a.notices()[0]!.querySelector<HTMLButtonElement>("button")!.focus();
      const sent = a.requests().length;
      const title = renamed ? c.renamed : c.app.title;
      await accepted(a, [opencode, { ...c.app, title }]);
      const shown = a.notices();
      assert.equal(shown.length, 1, "the notice stays");
      const button = shown[0]!.querySelector<HTMLButtonElement>("button")!;
      assert.equal(button.textContent, `Open ${title} setup`, "the button names the app as now titled");
      assert.equal(shown[0]!.textContent?.replace(button.textContent ?? "", "").trim(), renamed ? c.notice : c.notice.replace(c.renamed, c.app.title), "the notice's words");
      assert.equal(a.doc.activeElement, button, "focus stays on the notice's button");
      button.click(); await settle(); a.render();
      assert.equal(a.detail.title.textContent, title, "pressing it opens the app's setup");
      assert.equal(a.doc.activeElement, a.detail.title, "at its heading");
      assert.deepEqual(a.requests().slice(sent), ["agent-apps"], "only the list was read, and pressing sent nothing");
    } finally { a.dom.window.close(); }
  }));
}
