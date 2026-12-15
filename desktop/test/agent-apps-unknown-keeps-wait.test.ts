import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// A second install whose outcome is unknown shows only the unknown sentence and makes the list read-only. It does not settle the
// service's wait for the first install: the first Check again reads the list without asking for a pickup, so the wait the first
// install left comes back in its own words, as the accepted list leaves it, and only a later refreshed answer clears it. These cases
// drive the real panel class, bundled for a jsdom window, with every request recorded.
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

type Reason = "unconfirmed" | "agents-running";
type Refresh = { state: "refreshed" } | { state: "pending"; reason: Reason };

/** A stand-in service that answers a service-managed list, with a pickup result only when the request asks for a refresh. */
async function openPanel(initial: AgentApp[], installRefresh: Refresh) {
  let listed = initial;
  const requests: string[] = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "darwin",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; refresh?: boolean }) {
      if (request.op === "agent-apps") {
        requests.push(request.refresh ? "agent-apps:refresh" : "agent-apps");
        return reply({ apps: listed, management: "service", ...(request.refresh ? { serviceRefresh: { state: "refreshed" } } : {}) });
      }
      requests.push(`${request.op}:${request.name}`);
      if (request.name === "jcode") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_UNKNOWN", message: "The service disconnected before returning the install result." } };
      const found = listed.find(item => item.name === request.name)!;
      if (request.op === "agent-app-sign-in") return reply({ app: { ...found, state: "signed-in", missing: [] } });
      return reply({ app: { ...found, state: found.signIn ? "signed-out" : "installed", missing: [] }, serviceRefresh: installRefresh });
    },
  };
  const dom = new JSDOM(PANEL, { runScripts: "outside-only", url: "http://localhost" });
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke() { throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const { list: rows, message, refresh, detail, listParts } = panelParts(doc);
  const render = () => panel.renderPanel(rows, message, refresh, detail, listParts);
  await panel.load();
  render();
  return {
    dom, message, requests,
    list: (next: AgentApp[]) => { listed = next; },
    /** Press a visible row button by its accessible name, as a person does. */
    press: async (label: string) => { render(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); await settle(); render(); },
    checkAgain: async () => { await panel.load(true); await settle(); render(); },
    /** Every app action button a person could still press in the list. */
    enabledActions: () => { render(); return [...rows.querySelectorAll<HTMLButtonElement>(".app-action button")].filter(button => !button.disabled).map(button => button.getAttribute("aria-label")); },
    actions: () => requests.filter(request => !request.startsWith("agent-apps")),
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
const pi = (extra: Partial<AgentApp> = {}): AgentApp => ({ name: "pi", title: "pi", maker: "Mario Zechner", state: "installed", version: "1.0.0", install: { source: "pi.example" }, ...extra });
const claude = (extra: Partial<AgentApp> = {}): AgentApp => ({
  name: "claude", title: "Claude Code", maker: "Anthropic", state: "signed-in", version: "1.0.0", install: { source: "claude.ai" }, signIn: true, ...extra,
});
const jcode = (extra: Partial<AgentApp> = {}): AgentApp => ({ name: "jcode", title: "Jcode", maker: "Jeremy Huang", state: "missing", missing: ["jcode"], install: { source: "jcode.sh" }, ...extra });
const missing = (app: AgentApp): AgentApp => ({ ...app, state: "missing", missing: [app.name] });

const unknown = "Cotal couldn’t confirm whether the app changed. Choose Check again to see its current status.";
const waitTail = (reason: Reason) => reason === "unconfirmed"
  ? "Cotal couldn't confirm that the background service can use it. Choose Check again."
  : "Your spaces can use it once the running agents finish.";
const general = (reason: Reason) => reason === "unconfirmed"
  ? "Cotal couldn't confirm that the background service can use the new apps. Choose Check again."
  : "Your spaces can use the new apps once the running agents finish.";

/** pi installed only, or Claude Code installed and signed in by the sign-in the install goes on to. */
type Route = { label: string; app: AgentApp; press: string; actions: string[]; said: (reason: Reason) => string };
const ROUTES: Route[] = [
  { label: "pi installed", app: pi(), press: "Install: pi", actions: ["agent-app-install:pi"], said: reason => `pi is installed. ${waitTail(reason)}` },
  { label: "Claude Code installed and signed in", app: claude(), press: "Install: Claude Code", actions: ["agent-app-install:claude", "agent-app-sign-in:claude"],
    said: reason => `Claude Code is signed in. ${waitTail(reason)}` },
];
const SERVICE: { label: string; refresh: Refresh }[] = [
  { label: "pending, agents running", refresh: { state: "pending", reason: "agents-running" } },
  { label: "pending, unconfirmed", refresh: { state: "pending", reason: "unconfirmed" } },
  { label: "refreshed", refresh: { state: "refreshed" } },
];

/** Install the first app, then press Install: Jcode, whose outcome is unknown. Returns the panel after the unknown answer. */
async function unknownAfter(route: Route, refresh: Refresh) {
  const a = await openPanel([opencode, missing(route.app), jcode()], refresh);
  try {
    await a.press(route.press);
    a.list([opencode, route.app, jcode()]);
    await a.press("Install: Jcode");
    assert.equal(a.message.textContent, unknown, "only the unknown sentence shows, with no wait beside it");
    assert.deepEqual(a.enabledActions(), [], "no app action can be pressed while the outcome is unknown");
  } catch (error) { a.dom.window.close(); throw error; }
  return a;
}

/** The first Check again is one plain read; the second asks for a refresh, which answers refreshed and clears the line. */
async function bothChecks(a: Awaited<ReturnType<typeof openPanel>>, route: Route, firstRead: AgentApp[], expected: string, reads: number) {
  a.list(firstRead);
  await a.checkAgain();
  // The requests are checked before the line, so a red line still reports them.
  assert.deepEqual(a.requests.slice(reads), ["agent-apps"], "the first Check again is one plain read");
  assert.deepEqual(a.actions(), [...route.actions, "agent-app-install:jcode"], "no replay and no other action after the first Check again");
  assert.equal(a.message.textContent, expected, "the first Check again restores what the first install left");
  await a.checkAgain();
  assert.deepEqual(a.requests.slice(reads), ["agent-apps", "agent-apps:refresh"], "then one refresh");
  assert.deepEqual(a.actions(), [...route.actions, "agent-app-install:jcode"], "no replay and no other action");
  assert.equal(a.message.textContent, "", "the refreshed answer clears the line");
}

// The app owner's 12: the first install unchanged on the next list; only Jcode differs, listed installed or still missing.
for (const route of ROUTES) for (const service of SERVICE) for (const jcodeNow of ["installed", "missing"] as const) {
  const reason = service.refresh.state === "pending" ? service.refresh.reason : undefined;
  test(`${reason ? "" : "control: "}${route.label} (${service.label}), Jcode's install outcome unknown, Check again lists Jcode ${jcodeNow}: ${reason ? "the first install's wait comes back" : "the line stays empty"}`, reported(async () => {
    const a = await unknownAfter(route, service.refresh);
    try {
      const reads = a.requests.length;
      await bothChecks(a, route, [opencode, route.app, jcodeNow === "installed" ? jcode({ state: "installed", missing: [], version: "1.0.0" }) : jcode()], reason ? route.said(reason) : "", reads);
    } finally { a.dom.window.close(); }
  }));
}

// The app owner's 8 more: Jcode stays missing, and the list changes the first app. Another package ends the association, so only the
// general wait stands (green before the change); a Claude Code that no longer reads signed in keeps its install's wait, without the
// signed-in claim.
for (const reason of ["agents-running", "unconfirmed"] as const) {
  const changes: { label: string; route: Route; now: AgentApp; expected: string; red: boolean }[] = [
    { label: "pi's package replaced", route: ROUTES[0]!, now: pi({ package: "pi-next" }), expected: general(reason), red: false },
    { label: "Claude Code's package replaced", route: ROUTES[1]!, now: claude({ package: "claude-next" }), expected: general(reason), red: false },
    { label: "Claude Code now signed out", route: ROUTES[1]!, now: claude({ state: "signed-out" }), expected: `Claude Code is installed. ${waitTail(reason)}`, red: true },
    { label: "Claude Code now unreadable", route: ROUTES[1]!, now: claude({ state: "auth-unknown" }), expected: `Claude Code is installed. ${waitTail(reason)}`, red: true },
  ];
  for (const change of changes) {
    test(`${change.red ? "" : "control: "}${change.route.label} (pending, ${reason}), Jcode's install outcome unknown, Check again finds ${change.label}: "${change.expected}"`, reported(async () => {
      const a = await unknownAfter(change.route, { state: "pending", reason });
      try {
        const reads = a.requests.length;
        await bothChecks(a, change.route, [opencode, change.now, jcode()], change.expected, reads);
      } finally { a.dom.window.close(); }
    }));
  }
}
