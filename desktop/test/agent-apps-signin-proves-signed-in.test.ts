import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// A sign-in that succeeds proves the app is signed in. It proves the background service can use the app only when this window
// holds an explicit refreshed answer for that same app and package, with no list between them that dropped it or named another
// package. A plain list carries no pickup answer, so a fresh window that has only read the list says "{title} is signed in.", not
// "ready", and a later Check again adds the service's own answer. Each case checks the exact requests first, so a pass never comes
// from an extra refresh, a repeated install or a replayed sign-in. These cases drive the real panel class, bundled for a jsdom
// window, against a stand-in service the Manager manages.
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
const pending = (reason: Reason): Refresh => ({ state: "pending", reason });

/** The service both windows talk to: what it lists, what a Check again's pickup answers, and how the next install and sign-in end. */
interface Service {
  listed: AgentApp[]; checkAgainAnswer?: Refresh; installAnswer?: Refresh; signInEndsAs: "signed-in" | "signed-out"; management?: "service" | "local";
  /** The per-installation fact the service reports on the signed-in row; absent unless a case sets it. */
  readiness?: AgentApp["serviceReadiness"]; pathAdded?: string;
}

/** A window on `service`. Only a list read that asks for a refresh carries a pickup answer, as desktop-app-routing.ts listApps does. */
async function openWindow(service: Service) {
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
        const management = service.management ?? "service";
        return reply({ apps: service.listed, management, ...(request.refresh && service.checkAgainAnswer && management === "service" ? { serviceRefresh: service.checkAgainAnswer } : {}) });
      }
      requests.push(`${request.op}:${request.name}`);
      const found = service.listed.find(item => item.name === request.name)!;
      if (request.op === "agent-app-install") {
        const installed = { ...found, state: "signed-out" as const, missing: [] };
        service.listed = service.listed.map(item => item.name === found.name ? installed : item);
        return reply({ app: installed, ...(service.installAnswer ? { serviceRefresh: service.installAnswer } : {}), ...(service.pathAdded ? { pathAdded: service.pathAdded } : {}) });
      }
      const ended: AgentApp = { ...found, state: service.signInEndsAs, ...(service.signInEndsAs === "signed-in" && service.readiness ? { serviceReadiness: service.readiness } : {}) };
      service.listed = service.listed.map(item => item.name === found.name ? ended : item);
      return reply({ app: ended });
    },
  };
  const dom = new JSDOM(PANEL, { runScripts: "outside-only", url: "http://localhost" });
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke() { throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const { list, message, refresh, detail, listParts } = panelParts(doc);
  const render = () => panel.renderPanel(list, message, refresh, detail, listParts);
  // A fresh window reads the list once, plainly, as opening the panel does.
  await panel.load();
  render();
  return {
    dom, message, announced, requests,
    /** Whether the panel's Check again is a control the person can use now: shown and enabled. */
    checkAgainUsable: () => { render(); return !refresh.hidden && !refresh.disabled; },
    /** Press a visible row button by its accessible name, as a person does. */
    press: async (label: string) => { render(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); await settle(); render(); },
    /** A plain list read, as window focus sends; and the person's Check again. */
    passive: async () => { await panel.load(); render(); },
    checkAgain: async () => { await panel.load(true); await settle(); render(); },
  };
}

const claude = (extra: Partial<AgentApp> = {}): AgentApp => ({
  name: "claude", title: "Claude Code", maker: "Anthropic", state: "signed-out", missing: [], version: "1.0.0", install: { source: "claude.ai" }, signIn: true, ...extra,
});
const codex = (extra: Partial<AgentApp> = {}): AgentApp => ({
  name: "codex", title: "Codex", maker: "OpenAI", state: "signed-out", missing: [], version: "1.0.0", install: { source: "openai.com" }, signIn: true, ...extra,
});
const opencode: AgentApp = { name: "opencode", title: "OpenCode", maker: "SST", state: "installed", version: "1.0.0", install: { source: "opencode.ai" } };

const signedInWith = (title: string, reason: Reason) => reason === "unconfirmed"
  ? `${title} is signed in. Cotal couldn't confirm that the background service can use it. Choose Check again.`
  : `${title} is signed in. Your spaces can use it once the running agents finish.`;
const general = (reason: Reason) => reason === "unconfirmed"
  ? "Cotal couldn't confirm that the background service can use the new apps. Choose Check again."
  : "Your spaces can use the new apps once the running agents finish.";
const anyWait = /couldn't confirm that the background service|once the running agents finish/;

function reported(run: () => Promise<void>) {
  return async () => {
    try { await run(); } catch (error) {
      // A run's receipt keeps a line that starts with FAILED but not the assertion message, so the failing check is printed.
      console.log(`  FAILED: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      throw error;
    }
  };
}

// A. A fresh window over a signed-out app it never installed, a plain list, then Sign in: signed in, not ready. Only a later Check
// again adds the service's own answer: its pending advice for the two pending reasons, and no advice once it answers refreshed.
for (const make of [claude, codex]) {
  const title = make().title;
  for (const then of ["agents-running", "unconfirmed", "refreshed"] as const) {
    test(`A: a fresh window lists ${title} signed out, Sign in succeeds, then Check again answers ${then}`, reported(async () => {
      const service: Service = { listed: [opencode, make()], signInEndsAs: "signed-in" };
      const w = await openWindow(service);
      try {
        const before = w.announced.length;
        await w.press(`Sign in: ${title}`);
        assert.deepEqual(w.requests, ["agent-apps", `agent-app-sign-in:${make().name}`], "the plain list and the sign-in, and nothing else");
        assert.equal(w.message.textContent, `${title} is signed in.`, "the status line after the sign-in");
        assert.deepEqual(w.announced.slice(before + 1), [`${title} is signed in.`], "the one completion announcement");
        assert.equal(w.message.classList.contains("error"), false, "no pickup answer is not a failure");
        service.checkAgainAnswer = then === "refreshed" ? { state: "refreshed" } : pending(then);
        await w.checkAgain();
        assert.deepEqual(w.requests, ["agent-apps", `agent-app-sign-in:${make().name}`, "agent-apps:refresh"], "then the one Check again");
        if (then === "refreshed") assert.doesNotMatch(w.message.textContent ?? "", anyWait, "no pending advice once the service picked it up");
        else assert.equal(w.message.textContent, general(then), "the service's pending advice");
      } finally { w.dom.window.close(); }
    }));
  }
}

// B. Install Claude Code; its automatic sign-in ends signed out. A fresh window over the same signed-out list, then Sign in: signed
// in, not ready, whatever the old window's install was told, a refreshed answer included.
for (const told of ["refreshed", "unconfirmed", "agents-running"] as const) {
  test(`B: install answered ${told}, the automatic sign-in fails, a fresh window over the same list, Sign in succeeds: "Claude Code is signed in."`, reported(async () => {
    const service: Service = { listed: [opencode, claude({ state: "missing", missing: ["claude"] })], installAnswer: told === "refreshed" ? { state: "refreshed" } : pending(told), signInEndsAs: "signed-out" };
    const old = await openWindow(service);
    await old.press("Install: Claude Code");
    assert.deepEqual(old.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude"], "the old window: the list, the install and its sign-in");
    old.dom.window.close();
    service.signInEndsAs = "signed-in";
    const w = await openWindow(service);
    try {
      const before = w.announced.length;
      await w.press("Sign in: Claude Code");
      assert.deepEqual(w.requests, ["agent-apps", "agent-app-sign-in:claude"], "the fresh window: its plain list and the sign-in, no refresh and no install");
      assert.equal(w.message.textContent, "Claude Code is signed in.", "the status line after the sign-in");
      assert.deepEqual(w.announced.slice(before + 1), ["Claude Code is signed in."], "the one completion announcement");
    } finally { w.dom.window.close(); }
  }));
}

// C. What a window does know stays known: an install's pending reason in the same window, a Check again answered before Sign in, and
// an explicit refreshed answer for the same app and package with nothing between. A list between them that drops the app or names
// another package retires that answer. (A replacement the service has picked up, "Claude Code Next is ready.", stays covered by
// agent-apps-pending-identity.test.ts:129-143.)
for (const reason of ["unconfirmed", "agents-running"] as const) {
  test(`control: C, in the same window an install pending (${reason}), the automatic sign-in fails, Try again succeeds: the install's reason stays`, reported(async () => {
    const service: Service = { listed: [opencode, claude({ state: "missing", missing: ["claude"] })], installAnswer: pending(reason), signInEndsAs: "signed-out" };
    const w = await openWindow(service);
    try {
      await w.press("Install: Claude Code");
      service.signInEndsAs = "signed-in";
      await w.press("Try again: Claude Code");
      assert.deepEqual(w.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude", "agent-app-sign-in:claude"], "no refresh, no second install");
      assert.equal(w.message.textContent, signedInWith("Claude Code", reason), "signed in, and the install's own wait");
    } finally { w.dom.window.close(); }
  }));
}

test("control: C, in the same window an install, the automatic sign-in fails, Try again succeeds on a row the service reports ready: ready", reported(async () => {
  const service: Service = { listed: [opencode, claude({ state: "missing", missing: ["claude"] })], installAnswer: { state: "refreshed" }, signInEndsAs: "signed-out", readiness: "ready" };
  const w = await openWindow(service);
  try {
    await w.press("Install: Claude Code");
    service.signInEndsAs = "signed-in";
    await w.press("Try again: Claude Code");
    assert.deepEqual(w.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude", "agent-app-sign-in:claude"], "no refresh, no second install");
    assert.equal(w.message.textContent, "Claude Code is ready.", "the signed-in row the service reports ready");
  } finally { w.dom.window.close(); }
}));

test("control: C, a fresh window, Check again BEFORE Sign in, then Sign in succeeds on a row the service reports ready: ready", reported(async () => {
  const service: Service = { listed: [opencode, claude()], checkAgainAnswer: { state: "refreshed" }, signInEndsAs: "signed-in", readiness: "ready" };
  const w = await openWindow(service);
  try {
    await w.checkAgain();
    await w.press("Sign in: Claude Code");
    assert.deepEqual(w.requests, ["agent-apps", "agent-apps:refresh", "agent-app-sign-in:claude"], "the list, the one Check again, the sign-in");
    assert.equal(w.message.textContent, "Claude Code is ready.", "the signed-in row the service reports ready");
  } finally { w.dom.window.close(); }
}));

for (const reason of ["unconfirmed", "agents-running"] as const) {
  test(`control: C, a fresh window, Check again answered pending (${reason}) BEFORE Sign in, then Sign in succeeds: the wait stays`, reported(async () => {
    const service: Service = { listed: [opencode, claude()], checkAgainAnswer: pending(reason), signInEndsAs: "signed-in" };
    const w = await openWindow(service);
    try {
      await w.checkAgain();
      const before = w.announced.length;
      await w.press("Sign in: Claude Code");
      assert.deepEqual(w.requests, ["agent-apps", "agent-apps:refresh", "agent-app-sign-in:claude"], "the list, the one Check again, the sign-in");
      assert.equal(w.message.textContent, general(reason), "the service's wait stays");
      assert.deepEqual(w.announced.slice(before + 1), ["Claude Code is signed in."], "only the sign-in is announced");
    } finally { w.dom.window.close(); }
  }));
}

const between: [string, AgentApp[]][] = [
  ["a list that names another package under its name", [opencode, claude({ package: "claude-next", title: "Claude Code Next" })]],
  ["a list without Claude Code, then one with it back", [opencode]],
];
for (const [label, gap] of between) {
  test(`C: a fresh window, Check again answered refreshed, then ${label}, then Sign in succeeds on a row with no readiness fact: signed in, not ready`, reported(async () => {
    const service: Service = { listed: [opencode, claude()], checkAgainAnswer: { state: "refreshed" }, signInEndsAs: "signed-in" };
    const w = await openWindow(service);
    try {
      await w.checkAgain();
      service.listed = gap;
      await w.passive();
      if (!gap.some(item => item.name === "claude")) { service.listed = [opencode, claude()]; await w.passive(); }
      const title = service.listed.find(item => item.name === "claude")!.title;
      await w.press(`Sign in: ${title}`);
      const reads = gap.some(item => item.name === "claude") ? ["agent-apps"] : ["agent-apps", "agent-apps"];
      assert.deepEqual(w.requests, ["agent-apps", "agent-apps:refresh", ...reads, "agent-app-sign-in:claude"], "plain reads only between the Check again and the sign-in");
      assert.equal(w.message.textContent, `${title} is signed in.`, "the refreshed answer was for the app before the gap");
    } finally { w.dom.window.close(); }
  }));
}

// The app owner's other retirements of a refreshed answer: a newer pending answer, a change of who manages the apps, and a list that
// can no longer confirm the app's state.
for (const reason of ["unconfirmed", "agents-running"] as const) {
  test(`control: C, a fresh window, Check again refreshed, then Check again pending (${reason}), then Sign in succeeds: the newer wait stands`, reported(async () => {
    const service: Service = { listed: [opencode, claude()], checkAgainAnswer: { state: "refreshed" }, signInEndsAs: "signed-in" };
    const w = await openWindow(service);
    try {
      await w.checkAgain();
      service.checkAgainAnswer = pending(reason);
      await w.checkAgain();
      const before = w.announced.length;
      await w.press("Sign in: Claude Code");
      assert.deepEqual(w.requests, ["agent-apps", "agent-apps:refresh", "agent-apps:refresh", "agent-app-sign-in:claude"], "the list, two Check agains, the sign-in");
      assert.equal(w.message.textContent, general(reason), "the newer pending reason");
      assert.deepEqual(w.announced.slice(before + 1), ["Claude Code is signed in."], "only the sign-in is announced");
    } finally { w.dom.window.close(); }
  }));
}

test("C: a fresh window, Check again refreshed, then a list managed locally, then managed by the service again, then Sign in succeeds: signed in, not ready", reported(async () => {
  const service: Service = { listed: [opencode, claude()], checkAgainAnswer: { state: "refreshed" }, signInEndsAs: "signed-in" };
  const w = await openWindow(service);
  try {
    await w.checkAgain();
    service.management = "local";
    await w.passive();
    service.management = "service";
    await w.passive();
    await w.press("Sign in: Claude Code");
    assert.deepEqual(w.requests, ["agent-apps", "agent-apps:refresh", "agent-apps", "agent-apps", "agent-app-sign-in:claude"], "plain reads only between the Check again and the sign-in");
    assert.equal(w.message.textContent, "Claude Code is signed in.", "the refreshed answer was given under another management");
  } finally { w.dom.window.close(); }
}));

test("C: a fresh window, Check again refreshed, then a list that can't confirm Claude Code's sign-in, then it signed out, then Sign in succeeds: signed in, not ready", reported(async () => {
  const service: Service = { listed: [opencode, claude()], checkAgainAnswer: { state: "refreshed" }, signInEndsAs: "signed-in" };
  const w = await openWindow(service);
  try {
    await w.checkAgain();
    service.listed = [opencode, claude({ state: "auth-unknown" })];
    await w.passive();
    service.listed = [opencode, claude()];
    await w.passive();
    await w.press("Sign in: Claude Code");
    assert.deepEqual(w.requests, ["agent-apps", "agent-apps:refresh", "agent-apps", "agent-apps", "agent-app-sign-in:claude"], "plain reads only between the Check again and the sign-in");
    assert.equal(w.message.textContent, "Claude Code is signed in.", "an unconfirmed state between retires the answer");
  } finally { w.dom.window.close(); }
}));

// The one fact for "ready" under a service is the signed-in row's own serviceReadiness. No remembered refresh and no legacy
// serviceRefresh answer stand in for it, and a fact other than "ready" is not ready.
test("N1: an install the service answered refreshed, then a signed-in row with no readiness fact: signed in, not ready", reported(async () => {
  const service: Service = { listed: [opencode, claude({ state: "missing", missing: ["claude"] })], installAnswer: { state: "refreshed" }, signInEndsAs: "signed-out" };
  const w = await openWindow(service);
  try {
    await w.press("Install: Claude Code");
    service.signInEndsAs = "signed-in";
    await w.press("Try again: Claude Code");
    assert.deepEqual(w.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude", "agent-app-sign-in:claude"], "no refresh, no second install");
    assert.equal(w.message.textContent, "Claude Code is signed in.", "a legacy refreshed answer is not the readiness fact");
  } finally { w.dom.window.close(); }
}));

// An explicit pending fact for the signed-in installation is said, in the words installedMessage already uses, and points to Check
// again only when that control is there to use. Neither variant claims the service is waiting for running agents.
for (const readiness of ["pending-unconfirmed", "pending-agents-running"] as const) {
  test(`N2: a signed-in row the service reports ${readiness} says signed in and that the service is not confirmed`, reported(async () => {
    const service: Service = { listed: [opencode, claude()], signInEndsAs: "signed-in", readiness };
    const w = await openWindow(service);
    try {
      await w.press("Sign in: Claude Code");
      assert.deepEqual(w.requests, ["agent-apps", "agent-app-sign-in:claude"], "the list and the sign-in");
      const usable = w.checkAgainUsable();
      const said = `Claude Code is signed in. Cotal couldn't confirm that the background service can use it.${usable ? " Choose Check again." : ""}`;
      assert.equal(w.message.textContent, said, "signed in, with the service not confirmed");
      assert.doesNotMatch(w.message.textContent ?? "", /is ready|running agents/, "no ready, and no inferred wait for agents");
      assert.equal(w.announced.at(-1), said, "announced in the same words");
    } finally { w.dom.window.close(); }
  }));
}

test("N2 absent: a signed-in row with no readiness fact stays plain signed in, with no tail", reported(async () => {
  const service: Service = { listed: [opencode, claude()], signInEndsAs: "signed-in" };
  const w = await openWindow(service);
  try {
    await w.press("Sign in: Claude Code");
    assert.deepEqual(w.requests, ["agent-apps", "agent-app-sign-in:claude"], "the list and the sign-in");
    assert.equal(w.message.textContent, "Claude Code is signed in.");
  } finally { w.dom.window.close(); }
}));

test("N3: ready keeps the install's PATH line", reported(async () => {
  const service: Service = { listed: [opencode, claude({ state: "missing", missing: ["claude"] })], installAnswer: { state: "refreshed" }, signInEndsAs: "signed-in", readiness: "ready", pathAdded: "~/.zshrc" };
  const w = await openWindow(service);
  try {
    await w.press("Install: Claude Code");
    assert.deepEqual(w.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude"], "the install and its sign-in");
    assert.equal(w.message.textContent, "Claude Code is ready. Cotal added its folder to PATH in ~/.zshrc.");
  } finally { w.dom.window.close(); }
}));
