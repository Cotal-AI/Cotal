import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { AgentApp } from "../src/agent-apps-model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

// An install the background service has not yet picked up belongs to the app it installed, by name and package. A later successful
// sign-in for that same app, uninterrupted, says it is signed in and keeps the install's service wait in the same sentence; it never
// says ready while the wait stands. Once an accepted list drops the app, marks it missing or lists another package under its name, the
// install's association is gone for good, even if the app returns: the panel keeps only the general service warning, and the
// sign-in announces only that the app is signed in. A refreshed answer clears the wait. These cases drive the real panel class,
// bundled for a jsdom window, with every request and announcement recorded.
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

/** A stand-in service: each list answer and each sign-in reply is set by the case before the step that reads it. */
async function openPanel(initial: AgentApp[], installRefresh: Refresh) {
  let listed = initial;
  let listRefresh: Refresh | undefined;
  let signInAs: AgentApp["state"] | "refused" = "auth-unknown";
  let signInReadiness: AgentApp["serviceReadiness"];
  let managementNow = "service";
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
        // As the real routing answers: a service-managed list carries a pickup result only when the request asked for a refresh.
        return reply({ apps: listed, management: managementNow, ...(request.refresh && listRefresh && managementNow === "service" ? { serviceRefresh: listRefresh } : {}) });
      }
      requests.push(`${request.op}:${request.name}`);
      const found = listed.find(item => item.name === request.name)!;
      if (request.op === "agent-app-install" && request.name === "jcode") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } };
      // pi's install succeeds and reports that another copy of Cotal now runs the background service, with the pickup it could not
      // confirm, as desktop-app-routing.ts:229-230 answers; later other-copy lists carry no pickup result.
      if (request.op === "agent-app-install" && request.name === "pi") {
        listed = listed.map(item => item.name === "pi" ? { ...item, state: "installed", missing: [], version: "1.0.0" } : item);
        managementNow = "other-copy";
        return reply({ app: { ...found, state: "installed", missing: [], version: "1.0.0" }, serviceOwner: { kind: "app" }, serviceRefresh: { state: "pending", reason: "unconfirmed" } });
      }
      if (request.op === "agent-app-install") return reply({ app: { ...found, state: "signed-out", missing: [] }, serviceRefresh: installRefresh });
      if (signInAs === "refused") return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } };
      return reply({ app: { ...found, state: signInAs, ...(signInAs === "signed-in" && signInReadiness ? { serviceReadiness: signInReadiness } : {}) } });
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
    dom, doc, panel, render, message, announced, requests,
    list: (next: AgentApp[], refreshed?: Refresh) => { listed = next; listRefresh = refreshed; },
    manage: (next: string) => { managementNow = next; },
    /** How the next sign-in ends, and the per-installation readiness fact the service reports on a signed-in row (absent unless given). */
    signInEndsAs: (state: AgentApp["state"] | "refused", readiness?: AgentApp["serviceReadiness"]) => { signInAs = state; signInReadiness = readiness; },
    /** Press a visible row button by its accessible name, as a person does. */
    press: async (label: string) => { render(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); await settle(); render(); },
    /** A plain list read, as window focus sends; and the person's Check again. */
    passive: async () => { await panel.load(); render(); },
    checkAgain: async () => { await panel.load(true); await settle(); render(); },
    actions: () => requests.filter(request => !request.startsWith("agent-apps")),
  };
}

const claude = (extra: Partial<AgentApp> = {}): AgentApp => ({
  name: "claude", title: "Claude Code", maker: "Anthropic", state: "missing", missing: ["claude"], version: "1.0.0",
  install: { source: "claude.ai" }, signIn: true, ...extra,
});
const pi: AgentApp = { name: "pi", title: "pi", maker: "Mario Zechner", state: "missing", missing: ["pi"], install: { source: "pi.example" } };
const jcode: AgentApp = { name: "jcode", title: "Jcode", maker: "Jeremy Huang", state: "missing", missing: ["jcode"], install: { source: "jcode.sh" } };
const opencode: AgentApp = { name: "opencode", title: "OpenCode", maker: "SST", state: "installed", version: "1.0.0", install: { source: "opencode.ai" } };
const pending = (reason: Reason): Refresh => ({ state: "pending", reason });
const signedInWith = (title: string, reason: Reason) => reason === "unconfirmed"
  ? `${title} is signed in. Cotal couldn't confirm that the background service can use it. Choose Check again.`
  : `${title} is signed in. Your spaces can use it once the running agents finish.`;
const general = (reason: Reason) => reason === "unconfirmed"
  ? "Cotal couldn't confirm that the background service can use the new apps. Choose Check again."
  : "Your spaces can use the new apps once the running agents finish.";

function reported(run: () => Promise<void>) {
  return async () => {
    try { await run(); } catch (error) {
      // A run's receipt keeps a line that starts with FAILED but not the assertion message, so the failing check is printed.
      console.log(`  FAILED: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      throw error;
    }
  };
}

/** Install Claude Code while the service can't yet use it; its sign-in then finishes with a state Cotal can't read. */
async function installedPending(reason: Reason) {
  const a = await openPanel([opencode, claude()], pending(reason));
  a.signInEndsAs("auth-unknown");
  await a.press("Install: Claude Code");
  return a;
}

// 1. After Check again reads signed out, a deliberate sign-in that succeeds.
for (const reason of ["unconfirmed", "agents-running"] as const) {
  const shapes: [string, AgentApp, Refresh, string, boolean][] = [
    ["the same package, still pending", claude({ state: "signed-out", missing: [] }), pending(reason), signedInWith("Claude Code", reason), true],
    ["another package under the same name, still pending", claude({ state: "signed-out", missing: [], package: "claude-next", title: "Claude Code Next" }), pending(reason), "Claude Code Next is signed in.", true],
    ["a replacement the service has picked up", claude({ state: "signed-out", missing: [], package: "claude-next", title: "Claude Code Next" }), { state: "refreshed" }, "Claude Code Next is ready.", false],
  ];
  for (const [label, next, refreshed, said, red] of shapes) {
    test(`${red ? "" : "control: "}install pending (${reason}), sign-in unreadable, Check again finds ${label}, then Sign in succeeds: it says "${said}"`, reported(async () => {
      const a = await installedPending(reason);
      try {
        a.list([opencode, next], refreshed);
        await a.checkAgain();
        // The replacement the service reports ready on its signed-in row; the pending shapes carry no readiness fact.
        a.signInEndsAs("signed-in", red ? undefined : "ready");
        const before = a.announced.length;
        await a.press(`Sign in: ${next.title}`);
        assert.equal(a.message.textContent, red && label.startsWith("another") ? general(reason) : said, "the status line after the sign-in");
        assert.deepEqual(a.announced.slice(before + 1), [said], "the sign-in's result is announced once, in those words");
        assert.deepEqual(a.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude", "agent-apps:refresh", "agent-app-sign-in:claude"],
          "the first list, the install and its sign-in, the one Check again, the second sign-in, and nothing else");
      } finally { a.dom.window.close(); }
    }));
  }
}

// 2. An accepted list between the install and the successful sign-in: continuous keeps the association, a gap retires it for good.
for (const reason of ["unconfirmed", "agents-running"] as const) {
  const gaps: [string, AgentApp[] | undefined][] = [
    ["nothing in between", undefined],
    ["a list without Claude Code", [opencode]],
    ["a list with another package under its name", [opencode, claude({ state: "signed-out", missing: [], package: "claude-next" })]],
    ["a list that says Claude Code is missing", [opencode, claude()]],
  ];
  for (const [label, gap] of gaps) {
    test(`install pending (${reason}) then ${label}, then Claude Code back signed out and its sign-in succeeds`, reported(async () => {
      const a = await installedPending(reason);
      try {
        if (gap) {
          a.list(gap, pending(reason));
          await a.passive();
          assert.doesNotMatch(a.message.textContent ?? "", /Claude Code is installed/, "no stale installed banner during the gap");
        }
        a.list([opencode, claude({ state: "signed-out", missing: [] })], pending(reason));
        await a.passive();
        a.signInEndsAs("signed-in");
        const before = a.announced.length;
        await a.press("Sign in: Claude Code");
        const said = gap ? "Claude Code is signed in." : signedInWith("Claude Code", reason);
        assert.equal(a.message.textContent, gap ? general(reason) : said, "the status line after the sign-in");
        assert.deepEqual(a.announced.slice(before + 1), [said], "announced once");
        // A plain list read asks the service to pick apps up while it is waiting for running agents, as main's load() does.
        const read = reason === "agents-running" ? "agent-apps:refresh" : "agent-apps";
        assert.deepEqual(a.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude", ...(gap ? [read] : []), read, "agent-app-sign-in:claude"],
          "the first list, the install and its sign-in, the plain reads, the second sign-in, and nothing else");
      } finally { a.dom.window.close(); }
    }));
  }
}

// 3. Check again after the unreadable sign-in, by what it finds: the first four keep a service wait in the status line, a refreshed
// answer clears it. Which sentence carries the wait is not asserted here, only that it is the reason's and that nothing says ready.
const waitFor = (reason: Reason) => reason === "unconfirmed"
  ? /Cotal couldn't confirm that the background service can use (it|the new apps)\. Choose Check again\.$/
  : /(once|when) the running agents finish\.$/;
const oldAdvice = (reason: Reason) => reason === "unconfirmed" ? /couldn't confirm/ : /running agents finish/;
for (const reason of ["unconfirmed", "agents-running"] as const) {
  const results: [string, AgentApp, Refresh, boolean][] = [
    ["signed out", claude({ state: "signed-out", missing: [] }), pending(reason), true],
    ["still unreadable", claude({ state: "auth-unknown", missing: [] }), pending(reason), true],
    ["signed in", claude({ state: "signed-in", missing: [] }), pending(reason), true],
    ["a replacement still unreadable", claude({ state: "auth-unknown", missing: [], package: "claude-next" }), pending(reason), true],
    ["signed in and picked up", claude({ state: "signed-in", missing: [] }), { state: "refreshed" }, false],
  ];
  for (const [label, next, refreshed, waits] of results) {
    test(`guard: install pending (${reason}), sign-in unreadable, Check again finds Claude Code ${label}: ${waits ? "the wait stands" : "the wait is cleared"}`, reported(async () => {
      const a = await installedPending(reason);
      try {
        a.list([opencode, next], refreshed);
        const reads = a.requests.length;
        await a.checkAgain();
        if (waits && label.startsWith("a replacement")) assert.equal(a.message.textContent, general(reason), "a replacement keeps only the general wait");
        else if (waits) assert.match(a.message.textContent ?? "", waitFor(reason), "the status line keeps the service wait");
        else assert.equal(a.message.textContent, "", "the status line is cleared");
        assert.doesNotMatch(a.message.textContent ?? "", /is ready\./, "nothing says ready");
        assert.deepEqual(a.requests.slice(reads), ["agent-apps:refresh"], "one deliberate refresh and nothing else");
        assert.deepEqual(a.actions(), ["agent-app-install:claude", "agent-app-sign-in:claude"], "no action beyond the install and its sign-in");
      } finally { a.dom.window.close(); }
    }));
  }
}

test("control: an install the service picked up at once, then its sign-in succeeds: Claude Code is ready", reported(async () => {
  const a = await openPanel([opencode, claude()], { state: "refreshed" });
  try {
    a.signInEndsAs("signed-in", "ready");
    await a.press("Install: Claude Code");
    assert.equal(a.message.textContent, "Claude Code is ready.");
  } finally { a.dom.window.close(); }
}));

test("a list with no refresh answer is not a pickup: the wait stays after a later sign-in", reported(async () => {
  const a = await installedPending("unconfirmed");
  try {
    a.list([opencode, claude({ state: "signed-out", missing: [] })], undefined);
    await a.passive();
    a.signInEndsAs("signed-in");
    await a.press("Sign in: Claude Code");
    assert.equal(a.message.textContent, signedInWith("Claude Code", "unconfirmed"), "still signed in with the wait");
  } finally { a.dom.window.close(); }
}));

// With no app-specific claim, the general agents-running sentence is the same wherever the banner shows it, the list path included.
test("control: Check again that reports the service waiting for running agents, with no install of this window's to name, shows the general sentence", reported(async () => {
  const a = await openPanel([opencode, claude({ state: "signed-in", missing: [] })], { state: "refreshed" });
  try {
    a.list([opencode, claude({ state: "signed-in", missing: [] })], pending("agents-running"));
    await a.checkAgain();
    assert.equal(a.message.textContent, general("agents-running"), "the general agents-running sentence");
    assert.deepEqual(a.requests, ["agent-apps", "agent-apps:refresh"], "the first list and the one Check again, nothing else");
  } finally { a.dom.window.close(); }
}));

// The latest pending reason decides the sentence, in both directions.
const changes: [Reason, Reason][] = [["unconfirmed", "agents-running"], ["agents-running", "unconfirmed"]];
for (const [first, then] of changes) {
  test(`install pending (${first}), then Check again pending (${then}) with Claude Code still the same and signed out, then its sign-in succeeds: the ${then} sentence`, reported(async () => {
    const a = await installedPending(first);
    try {
      a.list([opencode, claude({ state: "signed-out", missing: [] })], pending(then));
      await a.checkAgain();
      assert.doesNotMatch(a.message.textContent ?? "", oldAdvice(first), "right after the list, the earlier reason's advice is gone");
      assert.match(a.message.textContent ?? "", waitFor(then), "right after the list, the latest reason's wait");
      a.signInEndsAs("signed-in");
      await a.press("Sign in: Claude Code");
      assert.equal(a.message.textContent, signedInWith("Claude Code", then), "the latest reason's sentence");
    } finally { a.dom.window.close(); }
  }));
}

// The latest pending reason decides right after Check again too, before any sign-in: the earlier reason's advice does not linger.
for (const [first, then] of changes) {
  for (const replaced of [false, true]) {
    test(`install pending (${first}), sign-in unreadable, then Check again pending (${then}) finding ${replaced ? "a replacement" : "the same package"} signed out: the ${then} advice, and no ${first} advice`, reported(async () => {
      const a = await installedPending(first);
      try {
        a.list([opencode, claude({ state: "signed-out", missing: [], ...(replaced ? { package: "claude-next" } : {}) })], pending(then));
        await a.checkAgain();
        const line = a.message.textContent ?? "";
        assert.doesNotMatch(line, oldAdvice(first), "the earlier reason's advice is gone");
        if (replaced) assert.equal(line, general(then), "a replacement keeps only the general wait for the latest reason");
        else assert.match(line, waitFor(then), "the latest reason's wait");
        assert.deepEqual(a.actions(), ["agent-app-install:claude", "agent-app-sign-in:claude"], "no action beyond the install and its sign-in");
      } finally { a.dom.window.close(); }
    }));
  }
}

// Another app's install starting, and then failing, does not erase the service's wait: the person still needs to know the earlier install
// has not been picked up. With no wait, the earlier success is not kept.
for (const reason of ["unconfirmed", "agents-running"] as const) {
  for (const signedIn of [false, true]) {
    test(`install pending (${reason})${signedIn ? " and signed in" : ""}, then Jcode's install starts and fails: the wait stays in the status line`, reported(async () => {
      const a = await openPanel([opencode, claude(), jcode], pending(reason));
      try {
        a.signInEndsAs(signedIn ? "signed-in" : "auth-unknown");
        await a.press("Install: Claude Code");
        const waiting = a.message.textContent ?? "";
        assert.match(waiting, waitFor(reason), "the wait shows first");
        await a.press("Install: Jcode");
        assert.equal(a.message.textContent, waiting, "the wait stays through Jcode's failed install");
        assert.deepEqual(a.actions(), ["agent-app-install:claude", "agent-app-sign-in:claude", "agent-app-install:jcode"], "only the installs and the sign-in");
      } finally { a.dom.window.close(); }
    }));
  }
}

test("control: an install the service picked up, then Jcode's install starts and fails: the earlier success is not kept", reported(async () => {
  const a = await openPanel([opencode, claude(), jcode], { state: "refreshed" });
  try {
    a.signInEndsAs("signed-in", "ready");
    await a.press("Install: Claude Code");
    assert.equal(a.message.textContent, "Claude Code is ready.", "the success shows first");
    await a.press("Install: Jcode");
    assert.equal(a.message.textContent, "", "no stale success after another install starts");
  } finally { a.dom.window.close(); }
}));

// A signed-in sentence needs the app to read signed in. After Try again signs Claude Code in while its install waits, a later plain list
// that reads it signed out or unreadable retires only the signed-in claim: the service's wait stays in the status line.
for (const later of ["signed-out", "auth-unknown"] as const) {
  test(`install pending (unconfirmed), sign-in refused, Try again succeeds, then a plain list reads Claude Code ${later}: no signed-in claim, the wait stays`, reported(async () => {
    const a = await openPanel([opencode, claude()], pending("unconfirmed"));
    try {
      a.signInEndsAs("refused");
      await a.press("Install: Claude Code");
      a.signInEndsAs("signed-in");
      await a.press("Try again: Claude Code");
      assert.equal(a.message.textContent, signedInWith("Claude Code", "unconfirmed"), "the signed-in sentence with the wait shows first");
      a.list([opencode, claude({ state: later, missing: [] })], undefined);
      await a.passive();
      const line = a.message.textContent ?? "";
      assert.doesNotMatch(line, /is signed in/, "no signed-in claim once the app no longer reads signed in");
      assert.match(line, waitFor("unconfirmed"), "the service's wait stays");
      assert.deepEqual(a.actions(), ["agent-app-install:claude", "agent-app-sign-in:claude", "agent-app-sign-in:claude"], "only the install and the two sign-ins");
    } finally { a.dom.window.close(); }
  }));
}

test("control: Try again signs Claude Code in while its install waits, and a plain list still reads it signed in: the signed-in sentence stays", reported(async () => {
  const a = await openPanel([opencode, claude()], pending("unconfirmed"));
  try {
    a.signInEndsAs("refused");
    await a.press("Install: Claude Code");
    a.signInEndsAs("signed-in");
    await a.press("Try again: Claude Code");
    a.list([opencode, claude({ state: "signed-in", missing: [] })], undefined);
    await a.passive();
    assert.equal(a.message.textContent, signedInWith("Claude Code", "unconfirmed"), "the signed-in sentence stays");
  } finally { a.dom.window.close(); }
}));

// A pickup that turns pending after an ordinary success: with no install of this window's waiting, the service's general wait replaces
// the success. A refreshed answer leaves the success as it is.
for (const reason of ["unconfirmed", "agents-running"] as const) {
  test(`Claude Code installed and picked up, signed in ("ready"), then Check again reports the service pending (${reason}): the general wait replaces the success`, reported(async () => {
    const a = await openPanel([opencode, claude()], { state: "refreshed" });
    try {
      a.signInEndsAs("signed-in", "ready");
      await a.press("Install: Claude Code");
      assert.equal(a.message.textContent, "Claude Code is ready.", "the success shows first");
      a.list([opencode, claude({ state: "signed-in", missing: [] })], pending(reason));
      await a.checkAgain();
      assert.equal(a.message.textContent, general(reason), "the service's general wait replaces the success");
      assert.deepEqual(a.actions(), ["agent-app-install:claude", "agent-app-sign-in:claude"], "only the install and its sign-in");
    } finally { a.dom.window.close(); }
  }));
}

test("control: Claude Code installed and picked up, signed in (\"ready\"), then Check again reports the service picked up: the status line is cleared, no wait", reported(async () => {
  const a = await openPanel([opencode, claude()], { state: "refreshed" });
  try {
    a.signInEndsAs("signed-in", "ready");
    await a.press("Install: Claude Code");
    assert.equal(a.message.textContent, "Claude Code is ready.", "the success shows first");
    a.list([opencode, claude({ state: "signed-in", missing: [] })], { state: "refreshed" });
    await a.checkAgain();
    assert.doesNotMatch(a.message.textContent ?? "", /running agents finish|couldn't confirm/, "no wait");
  } finally { a.dom.window.close(); }
}));

// Another app's install that succeeds and reports another copy of Cotal running the service ends this window's wait: the earlier wait
// sentence goes from the status line, its install record goes, and the owner notice stands. Nothing more is sent.
for (const reason of ["unconfirmed", "agents-running"] as const) {
  for (const signedIn of [false, true]) {
    test(`install pending (${reason})${signedIn ? " and signed in" : ""}, then pi's install succeeds under another copy: the earlier wait leaves the status line, and stays gone`, reported(async () => {
      const a = await openPanel([opencode, claude(), pi], pending(reason));
      try {
        a.signInEndsAs(signedIn ? "signed-in" : "auth-unknown");
        await a.press("Install: Claude Code");
        assert.match(a.message.textContent ?? "", waitFor(reason), "the wait shows first");
        await a.press("Install: pi");
        assert.ok(a.panel.ownerMessage, "the owner notice stands");
        assert.doesNotMatch(a.message.textContent ?? "", waitFor(reason), "the earlier wait leaves the status line");
        await a.passive();
        assert.doesNotMatch(a.message.textContent ?? "", waitFor(reason), "and does not come back on the next list");
        a.manage("service");
        a.list([opencode, claude({ state: "signed-out", missing: [] }), { ...pi, state: "installed", missing: [], version: "1.0.0" }], undefined);
        await a.passive();
        assert.doesNotMatch(a.message.textContent ?? "", waitFor(reason), "nor after the service returns to this copy");
        assert.deepEqual(a.actions(), ["agent-app-install:claude", "agent-app-sign-in:claude", "agent-app-install:pi"], "only the two installs and the sign-in");
      } finally { a.dom.window.close(); }
    }));
  }
}
