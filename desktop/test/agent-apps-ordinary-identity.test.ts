import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// An ordinary success notice, "{title} is installed." or "{title} is ready.", is about the app the action installed or signed in, by
// name and package. An accepted list that shows another package under that name, external or official, retires the whole notice, and
// it stays retired when the original package returns. The same package with only a new version keeps it. These cases drive the real
// panel class, bundled for a jsdom window, with every request and announcement recorded.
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

type Reply = { app: AgentApp; pathAdded?: string };

/** A stand-in service that answers a service-managed list, with a refreshed pickup only on a refresh request, and actions as set. */
async function openPanel(initial: AgentApp[]) {
  let listed = initial;
  const replies: Record<string, Reply> = {};
  const requests: string[] = [];
  const announced: string[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: (text: string) => { announced.push(text); },
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; refresh?: boolean }) {
      if (request.op === "agent-apps") {
        requests.push(request.refresh ? "agent-apps:refresh" : "agent-apps");
        return reply({ apps: listed, management: "service", ...(request.refresh ? { serviceRefresh: { state: "refreshed" } } : {}) });
      }
      requests.push(`${request.op}:${request.name}`);
      const answer = replies[`${request.op}:${request.name}`]!;
      return reply({ app: answer.app, ...(answer.pathAdded ? { pathAdded: answer.pathAdded } : {}), ...(request.op === "agent-app-install" ? { serviceRefresh: { state: "refreshed" } } : {}) });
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
  return {
    dom, doc, panel, render, message, detail, announced, requests,
    list: (next: AgentApp[]) => { listed = next; },
    answer: (key: string, next: Reply) => { replies[key] = next; },
    press: async (label: string) => { render(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); await settle(); render(); },
    /** A plain read, as window focus sends it, or the person's Check again. */
    read: async (how: "passive" | "check-again") => { await panel.load(how === "check-again"); await settle(); render(); },
  };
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

const opencode: AgentApp = { name: "opencode", title: "OpenCode", maker: "SST", state: "installed", version: "1.0.0", install: { source: "opencode.ai" } };
const piApp = (extra: Partial<AgentApp> = {}): AgentApp => ({ name: "pi", title: "pi", maker: "Mario Zechner", state: "installed", version: "1.0.0", install: { source: "pi.example" }, ...extra });
const claudeApp = (extra: Partial<AgentApp> = {}): AgentApp => ({
  name: "claude", title: "Claude Code", maker: "Anthropic", state: "signed-in", version: "1.0.0", install: { source: "claude.ai" }, signIn: true, ...extra,
});

/** The app owner's six variants: what the install left, and what a later accepted list shows under the same name. */
type Variant = { label: string; installed: Partial<AgentApp>; listed: Partial<AgentApp>; keeps: boolean };
const VARIANTS: Variant[] = [
  { label: "official, then the same official package with a new version", installed: {}, listed: { version: "1.1.0" }, keeps: true },
  { label: "official, then an external package with the same title", installed: {}, listed: { package: "community-build" }, keeps: false },
  { label: "official, then an external package renamed", installed: {}, listed: { package: "community-build", title: "Community Build" }, keeps: false },
  { label: "external A, then the same package A with a new version", installed: { package: "package-a" }, listed: { package: "package-a", version: "1.1.0" }, keeps: true },
  { label: "external A, then external B with the same title", installed: { package: "package-a" }, listed: { package: "package-b" }, keeps: false },
  { label: "external A, then the official package with the same title", installed: { package: "package-a" }, listed: {}, keeps: false },
];

/** Install pi only, or install Claude Code going on to a sign-in that succeeds; the service picked each up. */
const ROUTES: { label: string; make: (extra: Partial<AgentApp>) => AgentApp; press: string; said: string; actions: string[] }[] = [
  { label: "pi installed", make: piApp, press: "Install: pi", said: "pi is installed.", actions: ["agent-app-install:pi"] },
  { label: "Claude Code installed and signed in", make: claudeApp, press: "Install: Claude Code", said: "Claude Code is ready.", actions: ["agent-app-install:claude", "agent-app-sign-in:claude"] },
];

for (const route of ROUTES) for (const how of ["passive", "check-again"] as const) for (const v of VARIANTS) {
  test(`${v.keeps ? "control: " : ""}${route.label}, ${v.label}, read by ${how === "passive" ? "a passive read" : "Check again"}: the success ${v.keeps ? "stays" : "goes, and stays gone when the original returns"}`, reported(async () => {
    const installed = route.make(v.installed);
    const missing = { ...installed, state: "missing" as const, missing: [installed.name] };
    const a = await openPanel([opencode, missing]);
    try {
      a.answer(`agent-app-install:${installed.name}`, { app: route.make({ ...v.installed, state: route.make({}).signIn ? "signed-out" : "installed" }) });
      // The service reports the signed-in installation ready, the one fact a service sign-in's "ready" rests on.
      if (route.make({}).signIn) a.answer(`agent-app-sign-in:${installed.name}`, { app: { ...installed, serviceReadiness: "ready" } });
      await a.press(route.press);
      assert.equal(a.message.textContent, route.said, "the success shows first");
      const before = a.requests.length;
      a.list([opencode, route.make({ ...v.listed, state: installed.state })]);
      await a.read(how);
      assert.equal(a.message.textContent, v.keeps ? route.said : "", v.keeps ? "the same package keeps the success" : "another package retires the success");
      a.list([opencode, installed]);
      await a.read(how);
      assert.equal(a.message.textContent, v.keeps ? route.said : "", v.keeps ? "and keeps it on the next read" : "and it stays retired when the original returns");
      const read = how === "passive" ? "agent-apps" : "agent-apps:refresh";
      assert.deepEqual(a.requests.slice(before), [read, read], "the two reads and nothing else");
      assert.deepEqual(a.requests.filter(request => !request.startsWith("agent-apps")), route.actions, "no replay of the action");
    } finally { a.dom.window.close(); }
  }));
}

// Extra guards, outside the measured matrix: a direct sign-in, an install that added a PATH line, the official Hermes uv install, an
// unchanged list, and a sign-in reply whose package differs from the row listed before it.
test("guard: a direct successful sign-in for Claude Code, then another package under its name: the signed-in notice goes", reported(async () => {
  const a = await openPanel([opencode, claudeApp({ state: "signed-out" })]);
  try {
    a.answer("agent-app-sign-in:claude", { app: claudeApp() });
    await a.press("Sign in: Claude Code");
    // A plain list carries no pickup answer, so the sign-in shows the account, not the service.
    assert.equal(a.message.textContent, "Claude Code is signed in.", "the success shows first");
    a.list([opencode, claudeApp({ package: "community-build" })]);
    await a.read("passive");
    assert.equal(a.message.textContent, "", "another package retires the success");
  } finally { a.dom.window.close(); }
}));

test("guard: pi installed with a PATH line, then another package under its name: the whole notice goes, PATH line included", reported(async () => {
  const a = await openPanel([opencode, piApp({ state: "missing", missing: ["pi"] })]);
  try {
    a.answer("agent-app-install:pi", { app: piApp(), pathAdded: "~/.zshrc" });
    await a.press("Install: pi");
    assert.equal(a.message.textContent, "pi is installed. Cotal added its folder to PATH in ~/.zshrc.", "the success shows first");
    a.list([opencode, piApp({ package: "community-build" })]);
    await a.read("passive");
    assert.equal(a.message.textContent, "", "another package retires the whole notice");
  } finally { a.dom.window.close(); }
}));

test("guard: the official Hermes uv install, then an external Hermes package: the uv notice goes", reported(async () => {
  const hermes = (extra: Partial<AgentApp> = {}): AgentApp => ({ name: "hermes", title: "Hermes", maker: "Nous Research", state: "installed", version: "1.0.0", install: { source: "astral.sh" }, ...extra });
  const a = await openPanel([opencode, hermes({ state: "missing", missing: ["uv"] })]);
  try {
    a.answer("agent-app-install:hermes", { app: hermes() });
    await a.press("Install: Hermes");
    assert.equal(a.message.textContent, "uv is installed.", "the success shows first");
    a.list([opencode, hermes({ package: "hermes-agent" })]);
    await a.read("passive");
    assert.equal(a.message.textContent, "", "another package retires the uv notice");
  } finally { a.dom.window.close(); }
}));

test("control: pi installed, then an unchanged list: the success stays", reported(async () => {
  const a = await openPanel([opencode, piApp({ state: "missing", missing: ["pi"] })]);
  try {
    a.answer("agent-app-install:pi", { app: piApp() });
    await a.press("Install: pi");
    a.list([opencode, piApp()]);
    await a.read("passive");
    assert.equal(a.message.textContent, "pi is installed.", "the success stays");
  } finally { a.dom.window.close(); }
}));

test("guard: a sign-in reply names another package than the row listed before it: the claim follows the reply", reported(async () => {
  const a = await openPanel([opencode, claudeApp({ state: "signed-out" })]);
  try {
    a.answer("agent-app-sign-in:claude", { app: claudeApp({ package: "community-build" }) });
    await a.press("Sign in: Claude Code");
    assert.equal(a.message.textContent, "Claude Code is signed in.", "the success shows first");
    a.list([opencode, claudeApp({ package: "community-build" })]);
    await a.read("passive");
    assert.equal(a.message.textContent, "Claude Code is signed in.", "the reply's own package keeps the success");
    a.list([opencode, claudeApp()]);
    await a.read("passive");
    assert.equal(a.message.textContent, "", "the official package, which the reply did not name, retires it");
  } finally { a.dom.window.close(); }
}));
