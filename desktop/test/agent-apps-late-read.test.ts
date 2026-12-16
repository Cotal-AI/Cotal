import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { installedMessage, type AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// A plain list read can be in flight while an action on one app finishes. These cases drive the real panel class, bundled for a
// jsdom window, against a stand-in service that holds one completed read, answers each action once, and counts the requests.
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

interface Profile { name: string; platform: "darwin" | "win32"; management: "local" | "service" }
const profiles: Profile[] = [
  { name: "darwin local", platform: "darwin", management: "local" },
  { name: "darwin service", platform: "darwin", management: "service" },
  { name: "win32 local", platform: "win32", management: "local" },
];
type Install = "done" | "other-owner" | "unknown" | "pending";

const row = (name: string, state: AgentApp["state"]): AgentApp => ({
  name, title: name === "codex" ? "Codex" : name === "jcode" ? "Jcode" : "pi", maker: "Maker", state,
  ...(state === "missing" ? { missing: [name] } : { version: "1.0.0" }), install: { source: `${name}.example` },
});
const later = () => new Promise<void>(resolve => setImmediate(resolve));

async function openPanel(profile: Profile, initial: AgentApp[], install: Install = "done") {
  let listed = initial;
  let management: string = profile.management;
  const requests: string[] = [];
  let holdRead = false, refreshReads = 0;
  let serviceOnRefresh: { state: "refreshed" } | undefined;
  const heldReads: Array<(failed: boolean) => void> = [];
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const refusal = { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "The service could not list your agent apps." } };
  const change = (name: string, state: AgentApp["state"]) => {
    const next = { ...row(name, state) };
    listed = listed.map(item => item.name === name ? next : item);
    return next;
  };
  const host = {
    platform: () => profile.platform,
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string; refresh?: boolean }) {
      requests.push(request.op === "agent-apps" ? request.op : `${request.op}:${request.name}`);
      if (request.op === "agent-apps") {
        if (request.refresh) refreshReads++;
        // The answer is the list as it stood when the request arrived, delivered, or refused, whenever the case lets it go.
        const answer = reply({ apps: listed, management, ...(management === "other-copy" ? { serviceOwner: { kind: "app" } } : {}),
          ...(request.refresh && serviceOnRefresh ? { serviceRefresh: serviceOnRefresh } : {}) });
        if (!holdRead) return answer;
        holdRead = false;
        return new Promise(resolve => heldReads.push(failed => resolve(failed ? refusal : answer)));
      }
      if (request.op === "agent-app-sign-in") return reply({ app: change(request.name!, "signed-in") });
      if (install === "unknown") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_UNKNOWN", message: "The service disconnected before returning the install result." } };
      const app = change(request.name!, "installed");
      if (install === "other-owner") { management = "other-copy"; return reply({ app, serviceOwner: { kind: "app" }, serviceRefresh: { state: "pending", reason: "unconfirmed" } }); }
      if (install === "pending") return reply({ app, serviceRefresh: { state: "pending", reason: "unconfirmed" } });
      return reply({ app });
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
  /** What a person sees of one row and of the panel: the row's tone, every enabled action button, and whether the panel refuses changes.
   *  The row's own navigation button is not an action, and it stays enabled in every state. */
  const view = (name: string) => {
    render();
    const li = list.querySelector(`[data-app="${name}"]`)!;
    assert.equal(li.querySelector<HTMLButtonElement>(".app-open")?.disabled, false, "the row can still be opened");
    const enabled = [...li.querySelectorAll<HTMLButtonElement>(".app-action button")].filter(button => !button.disabled).map(button => button.getAttribute("aria-label"));
    return { tone: li.getAttribute("data-state"), enabled, readOnly: panel.readOnly as boolean };
  };
  const startHeldRead = async (): Promise<{ read: Promise<void> }> => {
    holdRead = true;
    // The pending call goes back inside an object: an async function would otherwise wait for the held call itself.
    const read = panel.load();
    for (let i = 0; i < 50 && heldReads.length === 0; i++) await later();
    assert.equal(heldReads.length, 1, "the read is held at the service");
    return { read };
  };
  const count = (request: string) => requests.filter(item => item === request).length;
  /** The sentence the panel shows above the list: its error when it has one, else the notice an action left. */
  const notice = (): string => { render(); return message.textContent ?? ""; };
  return {
    dom, panel, view, notice, startHeldRead, count,
    deliverRead: (failed = false) => heldReads.shift()!(failed),
    setListed: (next: AgentApp[]) => { listed = next; },
    refreshes: () => refreshReads,
    serviceAnswersRefresh: () => { serviceOnRefresh = { state: "refreshed" }; },
  };
}

const SIGNED_IN = { tone: "ready", enabled: [], readOnly: false };
const SIGNED_OUT = { tone: "warn", enabled: ["Sign in: Codex"], readOnly: false };

for (const profile of profiles) {
  test(`a read that started before a sign-in and arrives after it leaves Codex signed in on ${profile.name}`, async () => {
    const { dom, panel, view, startHeldRead, count, deliverRead } = await openPanel(profile, [row("codex", "signed-out")]);
    try {
      assert.deepEqual(view("codex"), SIGNED_OUT);
      const { read } = await startHeldRead();
      await panel.signIn("codex");
      assert.deepEqual(view("codex"), SIGNED_IN);
      deliverRead();
      await read;
      assert.equal(count("agent-app-sign-in:codex"), 1);
      assert.deepEqual(view("codex"), SIGNED_IN);
    } finally { dom.window.close(); }
  });
}

// Guard, never red on main: the earlier read is delivered first, so the sign-in's row is the last word.
test("a read that arrives before a sign-in starts leaves Codex signed in after it on darwin local", async () => {
  const { dom, panel, view, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, [row("codex", "signed-out")]);
  try {
    const { read } = await startHeldRead();
    deliverRead();
    await read;
    assert.deepEqual(view("codex"), SIGNED_OUT);
    await panel.signIn("codex");
    assert.equal(count("agent-app-sign-in:codex"), 1);
    assert.deepEqual(view("codex"), SIGNED_IN);
  } finally { dom.window.close(); }
});

// Guard, never red on main: a read that starts after the sign-in finished and says signed out is the newer fact, so the row changes.
test("a read that starts after a sign-in and says signed out changes Codex to signed out on darwin local", async () => {
  const { dom, panel, view, count, setListed } = await openPanel(profiles[0]!, [row("codex", "signed-out")]);
  try {
    await panel.signIn("codex");
    assert.deepEqual(view("codex"), SIGNED_IN);
    setListed([row("codex", "signed-out")]);
    await panel.load();
    assert.equal(count("agent-app-sign-in:codex"), 1);
    assert.deepEqual(view("codex"), SIGNED_OUT);
  } finally { dom.window.close(); }
});

// The same ordering for an install, which also sets what the service owner allows. One install each, on darwin local.
// An installed program whose connector declares no sign-in check reads as installed, not ready.
const missing = () => [row("jcode", "missing"), row("pi", "missing")];

test("a read that started before an install and arrives after it leaves Jcode installed", async () => {
  const { dom, panel, view, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, missing());
  try {
    const { read } = await startHeldRead();
    await panel.install("jcode");
    assert.equal(view("jcode").tone, "installed");
    deliverRead();
    await read;
    assert.equal(count("agent-app-install:jcode"), 1);
    assert.equal(view("jcode").tone, "installed");
    assert.deepEqual(view("jcode").enabled, []);
    assert.deepEqual(view("pi"), { tone: "missing", enabled: ["Install: pi"], readOnly: false }, "the other app keeps its own row");
  } finally { dom.window.close(); }
});

test("a read that started before an install that changes the service owner keeps the panel read only after it arrives", async () => {
  const { dom, panel, view, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, missing(), "other-owner");
  try {
    const { read } = await startHeldRead();
    await panel.install("jcode");
    assert.deepEqual(view("pi"), { tone: "missing", enabled: [], readOnly: true });
    deliverRead();
    await read;
    assert.equal(count("agent-app-install:jcode"), 1);
    assert.deepEqual(view("pi"), { tone: "missing", enabled: [], readOnly: true });
    assert.notEqual(panel.ownerMessage, "");
  } finally { dom.window.close(); }
});

// Guards, never red on main: an install the service could not confirm keeps every change blocked in either order.
for (const order of ["after", "before"] as const) {
  test(`a read that arrives ${order} an install whose result is unknown keeps every app change blocked`, async () => {
    const { dom, panel, view, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, missing(), "unknown");
    try {
      const { read } = await startHeldRead();
      if (order === "before") { deliverRead(); await read; }
      await panel.install("jcode");
      if (order === "after") { deliverRead(); await read; }
      assert.equal(count("agent-app-install:jcode"), 1);
      assert.deepEqual(view("jcode").enabled, []);
      assert.deepEqual(view("pi"), { tone: "missing", enabled: [], readOnly: true });
    } finally { dom.window.close(); }
  });
}

// Guard, never red on main: the earlier read is delivered first, so the install's own row is the last word.
test("a read that arrives before an install starts leaves Jcode installed after it", async () => {
  const { dom, panel, view, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, missing());
  try {
    const { read } = await startHeldRead();
    deliverRead();
    await read;
    await panel.install("jcode");
    assert.equal(count("agent-app-install:jcode"), 1);
    assert.deepEqual(view("jcode").tone, "installed");
    assert.deepEqual(view("pi"), { tone: "missing", enabled: ["Install: pi"], readOnly: false });
  } finally { dom.window.close(); }
});

// Guard, never red on main: with the owner changed, the old read delivered first leaves the panel read only.
test("a read that arrives before an install that changes the service owner leaves the panel read only", async () => {
  const { dom, panel, view, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, missing(), "other-owner");
  try {
    const { read } = await startHeldRead();
    deliverRead();
    await read;
    await panel.install("jcode");
    assert.equal(count("agent-app-install:jcode"), 1);
    assert.deepEqual(view("pi"), { tone: "missing", enabled: [], readOnly: true });
  } finally { dom.window.close(); }
});

// The whole older snapshot is discarded when an action supersedes it, so a change it held for another app shows one read later, from a read the
// person or the window starts. Nothing here starts a read, a service pickup or a second action by itself.
const SIGN_IN_NOTICE = installedMessage("Codex", {}, true);
const PENDING = { serviceRefresh: { state: "pending", reason: "unconfirmed" } } as const;

test("a held read that carries a change to pi is dropped while a Jcode install runs, and the next read shows pi", async () => {
  const { dom, panel, view, startHeldRead, count, refreshes, deliverRead, setListed } = await openPanel(profiles[0]!, missing());
  try {
    setListed([row("jcode", "missing"), row("pi", "installed")]);
    const { read } = await startHeldRead();
    await panel.install("jcode");
    deliverRead();
    await read;
    assert.equal(view("jcode").tone, "installed");
    assert.deepEqual(view("pi"), { tone: "missing", enabled: ["Install: pi"], readOnly: false });
    assert.deepEqual([count("agent-apps"), count("agent-app-install:jcode"), refreshes()], [2, 1, 0], "no read, install or pickup started by itself");
    await panel.load();
    assert.deepEqual([view("jcode").tone, view("pi").tone, count("agent-apps")], ["installed", "installed", 3]);
  } finally { dom.window.close(); }
});

test("a held read that carries a change to pi is dropped while a Codex sign-in runs, and the next read shows pi", async () => {
  const { dom, panel, view, startHeldRead, count, refreshes, deliverRead, setListed } = await openPanel(profiles[0]!, [row("codex", "signed-out"), row("pi", "missing")]);
  try {
    setListed([row("codex", "signed-out"), row("pi", "installed")]);
    const { read } = await startHeldRead();
    await panel.signIn("codex");
    deliverRead();
    await read;
    assert.deepEqual(view("codex"), SIGNED_IN);
    assert.deepEqual(view("pi"), { tone: "missing", enabled: ["Install: pi"], readOnly: false });
    assert.deepEqual([count("agent-apps"), count("agent-app-sign-in:codex"), refreshes()], [2, 1, 0]);
    await panel.load();
    assert.deepEqual([view("codex"), view("pi").tone, count("agent-apps")], [SIGNED_IN, "installed", 3]);
  } finally { dom.window.close(); }
});

// Guard, never red on the fix: a read that succeeds after the action does not replace the notice the action left.
test("a stale read that succeeds leaves the sign-in notice in place", async () => {
  const { dom, panel, notice, startHeldRead, deliverRead } = await openPanel(profiles[0]!, [row("codex", "signed-out")]);
  try {
    const { read } = await startHeldRead();
    await panel.signIn("codex");
    assert.equal(notice(), SIGN_IN_NOTICE);
    deliverRead();
    await read;
    assert.equal(notice(), SIGN_IN_NOTICE);
  } finally { dom.window.close(); }
});

test("a stale read that fails leaves the sign-in notice and the signed in row in place", async () => {
  const { dom, panel, view, notice, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, [row("codex", "signed-out")]);
  try {
    const { read } = await startHeldRead();
    await panel.signIn("codex");
    deliverRead(true);
    await read;
    assert.equal(count("agent-app-sign-in:codex"), 1);
    assert.equal(notice(), SIGN_IN_NOTICE);
    assert.deepEqual(view("codex"), SIGNED_IN);
  } finally { dom.window.close(); }
});

test("a stale read that fails leaves the install notice and the installed row in place", async () => {
  const { dom, panel, view, notice, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, missing());
  try {
    const { read } = await startHeldRead();
    await panel.install("jcode");
    const kept = notice();
    assert.equal(kept, installedMessage("Jcode", {}));
    deliverRead(true);
    await read;
    assert.equal(count("agent-app-install:jcode"), 1);
    assert.equal(notice(), kept);
    assert.deepEqual(view("pi"), { tone: "missing", enabled: ["Install: pi"], readOnly: false });
  } finally { dom.window.close(); }
});

test("a stale read that fails leaves the other copy warning in place after an install that changed the service owner", async () => {
  const { dom, panel, startHeldRead, count, deliverRead } = await openPanel(profiles[0]!, missing(), "other-owner");
  try {
    const { read } = await startHeldRead();
    await panel.install("jcode");
    const warning = panel.ownerMessage as string;
    assert.notEqual(warning, "");
    deliverRead(true);
    await read;
    assert.equal(count("agent-app-install:jcode"), 1);
    assert.equal(panel.ownerMessage, warning);
  } finally { dom.window.close(); }
});

test("a read that starts after an install and says Jcode is missing changes Jcode back to missing", async () => {
  const { dom, panel, view, count, setListed } = await openPanel(profiles[0]!, missing());
  try {
    await panel.install("jcode");
    assert.equal(view("jcode").tone, "installed", "the install's result first");
    setListed(missing());
    await panel.load();
    assert.equal(count("agent-app-install:jcode"), 1);
    assert.deepEqual(view("jcode"), { tone: "missing", enabled: ["Install: Jcode"], readOnly: false }, "the newer list wins over the install's result");
  } finally { dom.window.close(); }
});

// Guard, never red on the fix: no bookkeeping is left behind by an action that had no read in flight.
test("a read after an install, with no stale read before it, shows what the service now says", async () => {
  const { dom, panel, view, count, setListed } = await openPanel(profiles[0]!, missing());
  try {
    await panel.install("jcode");
    setListed([row("jcode", "installed"), row("pi", "installed")]);
    await panel.load();
    assert.deepEqual([view("jcode").tone, view("pi").tone, count("agent-apps")], ["installed", "installed", 2]);
  } finally { dom.window.close(); }
});

// Guard, never red on the fix: Check again after a dropped read sends its pickup request and applies its list.
test("Check again after a dropped stale read still reads with a pickup and shows the service list", async () => {
  const { dom, panel, view, startHeldRead, count, refreshes, deliverRead, setListed } = await openPanel(profiles[0]!, [row("codex", "signed-out"), row("pi", "missing")]);
  try {
    const { read } = await startHeldRead();
    await panel.signIn("codex");
    deliverRead();
    await read;
    setListed([row("codex", "signed-in"), row("pi", "installed")]);
    await panel.load(true);
    assert.deepEqual([refreshes(), count("agent-apps"), count("agent-app-sign-in:codex")], [1, 3, 1]);
    assert.deepEqual([view("codex"), view("pi").tone], [SIGNED_IN, "installed"]);
  } finally { dom.window.close(); }
});

// Guard, never red on the fix: the pending service notice an install left is kept by a dropped read and cleared only by a pickup that ran.
test("the pending service notice survives a dropped stale read and a pickup that ran clears it", async () => {
  const { dom, panel, notice, startHeldRead, refreshes, deliverRead, serviceAnswersRefresh } = await openPanel(profiles[0]!, missing(), "pending");
  try {
    const { read } = await startHeldRead();
    await panel.install("jcode");
    const pending = installedMessage("Jcode", PENDING);
    assert.equal(notice(), pending);
    deliverRead();
    await read;
    assert.deepEqual([notice(), refreshes()], [pending, 0]);
    serviceAnswersRefresh();
    await panel.load(true);
    assert.deepEqual([notice(), refreshes()], ["", 1]);
  } finally { dom.window.close(); }
});
