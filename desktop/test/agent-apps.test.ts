import { test } from "node:test";
import assert from "node:assert/strict";
import { installedMessage, orderedApps, parseApps, refusalDetail, refusalMessage, rowView, signInUrl, suggestedApp, type AgentApp } from "../src/agent-apps-model.ts";
import { DaemonRefusal } from "../src/model.ts";
import { PANEL, panelParts } from "./agent-apps-panel.ts";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

const app = (name: string, state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({ name, title: name.toUpperCase(), maker: "Maker", state, install: { source: `${name}.example` }, ...extra });

test("rows say where each application stands and offer the one next step", () => {
  assert.deepEqual(rowView(app("claude", "signed-in", { version: "2.1.3" }), undefined, "darwin"), { tone: "ready", status: "Signed in · version 2.1.3" });
  assert.deepEqual(rowView(app("pi", "installed"), undefined, "linux"), { tone: "installed", status: "Installed" });
  assert.deepEqual(rowView(app("claude", "auth-unknown"), undefined, "linux"), {
    tone: "warn", status: "Cotal couldn't check whether you're signed in.", action: { kind: "check-again", label: "Check again" },
  });
  assert.deepEqual(rowView(app("codex", "signed-out", { version: "0.1" }), undefined, "win32"), { tone: "warn", status: "Installed · version 0.1, not signed in", action: { kind: "sign-in", label: "Sign in", primary: true } });
  assert.deepEqual(rowView(app("jcode", "missing"), undefined, "linux"), { tone: "missing", status: "Not installed · installs from jcode.example", action: { kind: "install", label: "Install" } });
  // Before Install, a row says what it downloads and from where, and who declared the installer when it is not Cotal.
  assert.equal(rowView(app("hermes", "missing", { missing: ["uv"], install: { source: "astral.sh" } }), undefined, "linux").status, "Not installed · installs uv from astral.sh");
  assert.equal(rowView(app("claude", "missing", { missing: ["claude"], install: { source: "claude.ai" } }), undefined, "linux").status, "Not installed · installs from claude.ai");
  assert.equal(rowView(app("thing", "missing", { package: "cotal-connector-thing" }), undefined, "linux").status, "Not installed · installs from thing.example · package cotal-connector-thing");
  assert.deepEqual(rowView(app("pi", "missing", { install: { source: "pi.dev", needs: ["node", "npm"] } }), undefined, "linux"), { tone: "off", status: "Needs node and npm installed first" });
  // A declared harness with no installer for this system, and a connector that declares none.
  assert.deepEqual(rowView({ ...app("opencode", "missing"), install: undefined }, undefined, "win32"), { tone: "off", status: "No installer for Windows" });
  assert.deepEqual(rowView({ name: "custom", title: "custom", state: "missing" }, undefined, "linux"), { tone: "off", status: "Not installed" });
});

test("a running or failed action replaces the row's state", () => {
  const claude = app("claude", "missing", { install: { source: "claude.ai" } });
  assert.deepEqual(rowView(claude, { kind: "installing", line: "Installing native build latest…" }, "darwin"), { tone: "busy", status: "Installing from claude.ai…", line: "Installing native build latest…" });
  assert.deepEqual(rowView(claude, { kind: "signing-in" }, "darwin"), { tone: "busy", status: "Finish signing in in your browser" });
  assert.deepEqual(rowView(claude, { kind: "signing-in", url: "https://claude.ai/oauth/authorize?x=1" }, "darwin").action, { kind: "open-page", label: "Open sign-in page" });
  assert.deepEqual(rowView(claude, { kind: "failed", action: "install", message: "The installer stopped with exit code 1", detail: "curl: (56)" }, "darwin"),
    { tone: "failed", status: "Couldn’t install: The installer stopped with exit code 1", action: { kind: "install", label: "Try again" }, detail: "curl: (56)" });
  assert.equal(rowView(claude, { kind: "failed", action: "sign-in", message: "x" }, "darwin").status, "Couldn’t sign in: x");
});

test("Claude Code comes first and the no-app prompt suggests the first app it can install", () => {
  const apps = [app("hermes", "missing"), app("custom", "missing"), app("codex", "missing"), app("claude", "missing", { install: { source: "claude.ai", needs: ["curl"] } }), app("aaa", "missing")];
  assert.deepEqual(orderedApps(apps).map(item => item.name), ["claude", "codex", "hermes", "AAA", "CUSTOM"].map(name => name.toLowerCase()));
  // Claude Code's installer needs a missing tool here, so Codex is suggested; none installable means none.
  assert.equal(suggestedApp(apps)?.name, "codex");
  assert.equal(suggestedApp([app("claude", "installed"), { ...app("opencode", "missing"), install: undefined }]), undefined);
  // A connector that is not Cotal's own installs only from its row, which names its package.
  assert.equal(suggestedApp([app("claude", "installed"), app("thing", "missing", { package: "cotal-connector-thing" })]), undefined);
});

test("the list is refused unless every row has a known shape", () => {
  assert.equal(parseApps({ apps: [app("claude", "signed-in")] }).length, 1);
  for (const apps of [undefined, [{ name: "x", title: "x", state: "busy" }], [{ title: "x", state: "missing" }], [null]])
    assert.throws(() => parseApps({ apps } as Record<string, unknown>), /unsupported/);
});

test("sign-in pages are only https addresses the CLI printed", () => {
  assert.equal(signInUrl("https://claude.ai/oauth/authorize?code=true&state=abc"), "https://claude.ai/oauth/authorize?code=true&state=abc");
  assert.equal(signInUrl("If the browser didn't open, visit: https://auth.openai.com/x \"quoted\""), "https://auth.openai.com/x");
  assert.equal(signInUrl("http://localhost:1455/callback"), undefined);
  assert.equal(signInUrl("Opening browser to sign in…"), undefined);
});

test("a refusal shows its first line, and its installer output as detail", () => {
  const refusal = new DaemonRefusal("OPERATION_FAILED", "the installer stopped with exit code 1\nNext: choose Check again", "INSTALLER_FAILED", undefined, "curl: (6) Could not resolve host" as unknown as Record<string, unknown>);
  assert.equal(refusalMessage(refusal), "The installer stopped with exit code 1");
  assert.equal(refusalDetail(refusal), "curl: (6) Could not resolve host");
  assert.equal(refusalDetail(new Error("x")), undefined);
  assert.equal(refusalMessage(new Error("")), "The operation could not finish");
});

// Red before the change: a row whose sign-in is being cancelled shows the app owner's `Cancelling…` and offers no action,
// where main reads the row's account state and offers Sign in. The activity kind is cast so this compiles on main.
test("a sign-in being cancelled shows Cancelling… and no action", () => {
  const view = rowView(app("codex", "signed-out"), { kind: "cancelling" } as unknown as Parameters<typeof rowView>[1], "linux");
  assert.equal(view.status, "Cancelling…");
  assert.equal(view.tone, "busy");
  assert.equal(view.action, undefined);
});

// Red before the change: the sentence says "Codex is ready." for a confirmed account status alone. Wording beyond
// "Signed in" is the app owner's and is not asserted. The two "is ready." lines in the test below pin today's wording
// and must change with the product commit.
test("a confirmed sign-in says Signed in and does not claim Ready", () => {
  const said = installedMessage("Codex", {}, true);
  assert.match(said, /signed in/i);
  assert.doesNotMatch(said, /ready/i);
  assert.doesNotMatch(installedMessage("Codex", { pathAdded: "your user PATH" }, true), /ready/i);
});

test("a finished install says it is installed, also when the background service has not picked it up yet", () => {
  assert.equal(installedMessage("Hermes", { serviceRefresh: { state: "refreshed" } }), "Hermes is installed.");
  assert.equal(installedMessage("Codex", { pathAdded: "your user PATH" }), "Codex is installed. Cotal added its folder to PATH in your user PATH.");
  assert.equal(installedMessage("Pi", { serviceRefresh: { state: "pending", reason: "agents-running" } }), "Pi is installed. Your spaces can use it once the running agents finish.");
  assert.equal(installedMessage("Hermes", { serviceRefresh: { state: "pending", reason: "unconfirmed" } }), "Hermes is installed. Cotal couldn't confirm that the background service can use it. Choose Check again.");
  // The sign-in that follows an install keeps what the service has not done yet.
  assert.equal(installedMessage("Codex", {}, true), "Codex is ready.");
  assert.equal(installedMessage("Codex", { serviceRefresh: { state: "refreshed" }, pathAdded: "your user PATH" }, true), "Codex is ready. Cotal added its folder to PATH in your user PATH.");
  assert.equal(installedMessage("Claude Code", { serviceRefresh: { state: "pending", reason: "agents-running" } }, true), "Claude Code is signed in. Your spaces can use it once the running agents finish.");
  assert.equal(installedMessage("Claude Code", { serviceRefresh: { state: "pending", reason: "unconfirmed" } }, true), "Claude Code is signed in. Cotal couldn't confirm that the background service can use it. Choose Check again.");
});

test("an installed program with no sign-in check reads Installed, not Ready", () => {
  const view = rowView(app("pi", "installed", { version: "0.9.1" }), undefined, "linux");
  assert.notEqual(view.tone, "ready");
  assert.equal(view.status, "Installed · version 0.9.1");
  assert.equal(view.action, undefined);
});

test("guard, green before the change: rows with a sign-in check keep their actions", () => {
  assert.deepEqual(rowView(app("codex", "signed-out"), undefined, "darwin").action, { kind: "sign-in", label: "Sign in", primary: true });
  assert.deepEqual(rowView(app("claude", "auth-unknown"), undefined, "darwin").action, { kind: "check-again", label: "Check again" });
  assert.equal(rowView(app("claude", "signed-in"), undefined, "darwin").tone, "ready");
});

// The official Hermes connector requires uv and the service checks and versions uv; only Cotal's own connector has no
// package field, so a connector that is merely named or titled Hermes is read as any other row.
const officialHermes = (state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp =>
  ({ name: "hermes", title: "Hermes", maker: "Nous Research", state, install: { source: "astral.sh" }, ...extra });

test("the official Hermes row says uv is installed and gives uv's version", () => {
  const status = rowView(officialHermes("installed", { version: "0.8.4" }), undefined, "linux").status;
  assert.match(status, /^uv installed/);
  assert.match(status, /0\.8\.4/);
});

test("guard, green before the change: the official Hermes row, missing, keeps its source and Install", () => {
  assert.deepEqual(rowView(officialHermes("missing", { missing: ["uv"] }), undefined, "linux"),
    { tone: "missing", status: "Not installed · installs uv from astral.sh", action: { kind: "install", label: "Install" } });
});

test("guard, green before the change: a third-party connector named Hermes reads as any row", () => {
  assert.equal(rowView(officialHermes("installed", { version: "2.0.0", package: "cotal-connector-hermes-fork" }), undefined, "linux").status, "Installed · version 2.0.0");
});

// An action leaves one notice about one app. A later successful list can say that what the notice claims is no longer so. These cases
// drive the real panel class, bundled for a jsdom window, against a stand-in service that answers each request and records it.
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

interface World { listed: AgentApp[]; requests: string[]; service?: { state: "pending"; reason: "unconfirmed" }; release: (() => void)[] }
/** Requests a case holds until it calls `world.release`, and requests the service refuses. */
interface Control { hold?: string[]; fail?: string[]; installAs?: AgentApp["state"] }

/** The panel over a service that lists `initial` until a case changes `world.listed`. An install of Claude Code ends signed out, as the service reports it. */
async function openPanel(initial: AgentApp[], service?: World["service"], control: Control = {}) {
  const world: World = { listed: initial, requests: [], release: [], ...(service ? { service } : {}) };
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string }) {
      world.requests.push(request.op === "agent-apps" ? request.op : `${request.op}:${request.name}`);
      if (request.op === "agent-apps") return reply({ apps: world.listed, management: "local" });
      if (control.hold?.includes(request.op)) await new Promise<void>(resolve => { world.release.push(resolve); });
      if (control.fail?.includes(request.op)) return { v: 1, event: "result", ok: false, error: { code: "OPERATION_FAILED", message: "it stopped" } };
      const found = world.listed.find(item => item.name === request.name)!;
      const installing = request.op === "agent-app-install";
      const state = installing ? (control.installAs ?? (request.name === "claude" ? "signed-out" : "installed")) : "signed-in";
      return reply({ app: { ...found, state }, ...(installing && world.service ? { serviceRefresh: world.service } : {}) });
    },
  };
  const dom = new JSDOM(PANEL, { runScripts: "outside-only", url: "http://localhost" });
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke() { throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const { list, message, refresh, detail, listParts } = panelParts(doc);
  const shown = (): string => { panel.renderPanel(list, message, refresh, detail, listParts); return message.textContent ?? ""; };
  await panel.load();
  /** Every progress line the pane shows, in order. */
  const progress = () => [...doc.querySelectorAll("[data-action-progress]")].map(line => line.textContent);
  /** Press a row's button by its accessible name, as a person does. */
  const press = (label: string) => { shown(); doc.querySelector<HTMLButtonElement>(`#app-list button[aria-label="${label}"]`)!.click(); };
  return { dom, panel, world, shown, progress, press };
}

const apps = (...rows: [string, AgentApp["state"], string][]): AgentApp[] => rows.map(([name, state, title]) => app(name, state, { title }));
/** The list as it reads once `name` is in `state`, or not listed at all. */
const becomes = (list: AgentApp[], name: string, state: AgentApp["state"] | "absent"): AgentApp[] =>
  state === "absent" ? list.filter(item => item.name !== name) : list.map(item => item.name === name ? { ...item, state } : item);
const again = (panel: { load(refresh?: boolean): Promise<void> }, how: "refresh" | "reopen") => panel.load(how === "refresh");

for (const listed of ["signed-out", "auth-unknown", "missing", "absent"] as const) {
  for (const how of ["refresh", "reopen"] as const) {
    test(`a sign-in notice is dropped when the next list on ${how} says the app is ${listed}`, async () => {
      const { dom, panel, world, shown } = await openPanel(apps(["claude", "signed-in", "Claude Code"], ["codex", "signed-out", "Codex"]));
      try {
        await panel.signIn("codex");
        assert.equal(shown(), "Codex is ready.");
        world.listed = becomes(world.listed, "codex", listed);
        await again(panel, how);
        assert.equal(shown(), "");
        assert.deepEqual(world.requests, ["agent-apps", "agent-app-sign-in:codex", "agent-apps"]);
      } finally { dom.window.close(); }
    });
  }
}

for (const how of ["refresh", "reopen"] as const) {
  test(`a sign-in notice stays when the next list on ${how} still says the app is signed in`, async () => {
    const { dom, panel, world, shown } = await openPanel(apps(["claude", "signed-in", "Claude Code"], ["codex", "signed-out", "Codex"]));
    try {
      await panel.signIn("codex");
      world.listed = becomes(world.listed, "codex", "signed-in");
      await again(panel, how);
      assert.equal(shown(), "Codex is ready.");
      assert.deepEqual(world.requests, ["agent-apps", "agent-app-sign-in:codex", "agent-apps"]);
    } finally { dom.window.close(); }
  });

  test(`a sign-in notice for one app is untouched on ${how} when other apps change`, async () => {
    const { dom, panel, world, shown } = await openPanel(apps(["claude", "signed-in", "Claude Code"], ["codex", "signed-out", "Codex"], ["hermes", "installed", "Hermes"]));
    try {
      await panel.signIn("codex");
      world.listed = becomes(becomes(becomes(world.listed, "codex", "signed-in"), "claude", "signed-out"), "hermes", "absent");
      await again(panel, how);
      assert.equal(shown(), "Codex is ready.");
    } finally { dom.window.close(); }
  });
}

for (const listed of ["signed-out", "auth-unknown"] as const) {
  for (const how of ["refresh", "reopen"] as const) {
    test(`an install-only notice stays when the next list on ${how} says the app is installed and ${listed}`, async () => {
      const { dom, panel, world, shown } = await openPanel(apps(["claude", "signed-in", "Claude Code"], ["pi", "missing", "pi"]));
      try {
        await panel.install("pi");
        assert.equal(shown(), "pi is installed.");
        world.listed = becomes(world.listed, "pi", listed);
        await again(panel, how);
        assert.equal(shown(), "pi is installed.");
        assert.deepEqual(world.requests, ["agent-apps", "agent-app-install:pi", "agent-apps"]);
      } finally { dom.window.close(); }
    });
  }
}

for (const listed of ["missing", "absent"] as const) {
  for (const how of ["refresh", "reopen"] as const) {
    test(`an install-only notice is dropped when the next list on ${how} says the app is ${listed}`, async () => {
      const { dom, panel, world, shown } = await openPanel(apps(["claude", "signed-in", "Claude Code"], ["pi", "missing", "pi"]));
      try {
        await panel.install("pi");
        assert.equal(shown(), "pi is installed.");
        world.listed = becomes(world.listed, "pi", listed);
        await again(panel, how);
        assert.equal(shown(), "");
        assert.deepEqual(world.requests, ["agent-apps", "agent-app-install:pi", "agent-apps"]);
      } finally { dom.window.close(); }
    });
  }
}

// The service-pending notice has its own rule: only a refresh that ran clears it. A list that no longer says signed in does not.
test("a service-pending notice is kept when the next list says the app is signed out, because a read that ran no pickup cannot clear it", async () => {
  const { dom, panel, world, shown } = await openPanel(apps(["claude", "missing", "Claude Code"]), { state: "pending", reason: "unconfirmed" });
  try {
    await panel.install("claude");
    const pending = "Claude Code is signed in. Cotal couldn't confirm that the background service can use it. Choose Check again.";
    assert.equal(shown(), pending);
    world.listed = becomes(world.listed, "claude", "signed-out");
    await panel.load(true);
    assert.equal(shown(), pending);
    assert.deepEqual(world.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude", "agent-apps"]);
  } finally { dom.window.close(); }
});

const settle = async () => { for (let i = 0; i < 25; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

/** Let every held request finish before the window closes, so the progress line's own observer has stopped by then. A
 *  case that fails while a request is held would otherwise leave that observer to fire on a closed window. */
async function closeAfterRelease(dom: { window: { close(): void } }, world: World) {
  world.release.forEach(release => release()); await settle();
  dom.window.close();
}

// One action shows one progress line. An install that goes on to sign in changes that line to the sign-in's own, so the install's
// line is never shown beside the notice that the app is installed, and the line goes when the sign-in ends, either way.
for (const outcome of ["signed-in", "failed"] as const) {
  test(`Install that goes on to sign in shows the sign-in's line, once, while the sign-in waits, and no line after it has ${outcome}`, async () => {
    const { dom, world, shown, progress, press } = await openPanel(apps(["claude", "missing", "Claude Code"]), undefined, { hold: ["agent-app-sign-in"], ...(outcome === "failed" ? { fail: ["agent-app-sign-in"] } : {}) });
    try {
      press("Install: Claude Code"); await settle();
      assert.deepEqual(world.requests, ["agent-apps", "agent-app-install:claude", "agent-app-sign-in:claude"]);
      assert.equal(shown(), "Claude Code is installed.");
      assert.deepEqual(progress(), ["Sign in to Claude Code in your browser."], "the install's line became the sign-in's line");
      world.release.forEach(release => release()); await settle();
      assert.deepEqual(progress(), [], `the line goes when the sign-in has ${outcome}`);
      if (outcome === "signed-in") assert.equal(shown(), "Claude Code is ready.");
    } finally { await closeAfterRelease(dom, world); }
  });
}

for (const [action, label, op, line] of [
  ["install", "Install: pi", "agent-app-install", "Installing pi from pi.example…"],
  ["sign-in", "Sign in: Codex", "agent-app-sign-in", "Sign in to Codex in your browser."],
] as const) {
  for (const outcome of ["finished", "failed"] as const) {
    test(`${action} on its own shows its own line while it runs, and no line once it has ${outcome}`, async () => {
      const { dom, world, progress, press } = await openPanel(apps(["claude", "signed-in", "Claude Code"], ["codex", "signed-out", "Codex"], ["pi", "missing", "pi"]), undefined, { hold: [op], ...(outcome === "failed" ? { fail: [op] } : {}) });
      try {
        press(label); await settle();
        assert.deepEqual(progress(), [line]);
        world.release.forEach(release => release()); await settle();
        assert.deepEqual(progress(), []);
        assert.equal(world.requests.filter(request => request.startsWith(op)).length, 1);
      } finally { await closeAfterRelease(dom, world); }
    });
  }
}

// Hermes's progress line says what is being installed: uv on the official path, Hermes itself when a package is listed.
const hermesTargets: [string, Partial<AgentApp>, string][] = [
  ["the official uv path", { install: { source: "astral.sh" }, missing: ["uv"] }, "Installing uv for Hermes from astral.sh…"],
  ["a listed package with its own executable", { install: { source: "astral.sh" }, package: "hermes-agent", missing: ["hermes"] }, "Installing Hermes from astral.sh…"],
];
for (const [kind, extra, line] of hermesTargets) {
  test(`Hermes on ${kind}: Install shows the line naming what it installs, once, and sends one install`, async () => {
    const { dom, world, progress, press } = await openPanel([app("hermes", "missing", { title: "Hermes", ...extra })], undefined, { hold: ["agent-app-install"] });
    try {
      press("Install: Hermes"); await settle();
      assert.deepEqual(progress(), [line], "the progress line names what is being installed");
      world.release.forEach(release => release()); await settle();
      assert.equal(world.requests.filter(request => request.startsWith("agent-app-install")).length, 1);
    } finally { await closeAfterRelease(dom, world); }
  });
}

// Guards, green before any Jcode status read exists: the daemon declares no sign-in check for Jcode, so a Jcode row never reads signed out, and nothing offers or
// starts a sign-in for it. They name the behaviour to keep until a status read and a sign-in flow are both ready.
const jcodeRow = (state: AgentApp["state"]) => app("jcode", state, { title: "Jcode" });

test("guard, green before the change: a Jcode row with no sign-in check reads Installed and offers no action", () => {
  const view = rowView(jcodeRow("installed"), undefined, "linux");
  assert.equal(view.tone, "installed");
  assert.equal(view.status, "Installed");
  assert.equal(view.action, undefined);
});

test("guard, green before the change: a Jcode row that could not be checked offers Check again and never Sign in", () => {
  const view = rowView(jcodeRow("auth-unknown"), undefined, "linux");
  assert.deepEqual(view.action, { kind: "check-again", label: "Check again" });
  assert.notEqual(view.action?.kind, "sign-in");
});

for (const installedAs of ["installed", "auth-unknown"] as const) {
  test(`guard, green before the change: Install on Jcode answered ${installedAs} starts no sign-in and shows no Sign in button`, async () => {
    const { dom, world, shown, press } = await openPanel(apps(["claude", "signed-in", "Claude Code"], ["jcode", "missing", "Jcode"]), undefined, { installAs: installedAs });
    try {
      press("Install: Jcode"); await settle();
      assert.deepEqual(world.requests, ["agent-apps", "agent-app-install:jcode"]);
      shown();
      assert.equal(dom.window.document.querySelector('#app-list button[aria-label="Sign in: Jcode"]'), null);
    } finally { await closeAfterRelease(dom, world); }
  });
}
