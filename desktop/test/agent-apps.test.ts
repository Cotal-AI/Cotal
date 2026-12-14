import { test } from "node:test";
import assert from "node:assert/strict";
import { installedMessage, orderedApps, parseApps, refusalDetail, refusalMessage, rowView, signInUrl, suggestedApp, type AgentApp } from "../src/agent-apps-model.ts";
import { DaemonRefusal } from "../src/model.ts";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "vite";
const { JSDOM } = createRequire(import.meta.url)("jsdom");

const app = (name: string, state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({ name, title: name.toUpperCase(), maker: "Maker", state, install: { source: `${name}.example` }, ...extra });

test("rows say where each application stands and offer the one next step", () => {
  assert.deepEqual(rowView(app("claude", "signed-in", { version: "2.1.3" }), undefined, "darwin"), { tone: "ready", status: "Signed in · version 2.1.3" });
  assert.deepEqual(rowView(app("pi", "installed"), undefined, "linux"), { tone: "ready", status: "Installed" });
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

interface World { listed: AgentApp[]; requests: string[]; service?: { state: "pending"; reason: "unconfirmed" } }

/** The panel over a service that lists `initial` until a case changes `world.listed`. An install of Claude Code ends signed out, as the service reports it. */
async function openPanel(initial: AgentApp[], service?: World["service"]) {
  const world: World = { listed: initial, requests: [], ...(service ? { service } : {}) };
  const reply = (result: Record<string, unknown>) => ({ v: 1, event: "result", ok: true, result });
  const host = {
    platform: () => "linux",
    announce: () => {},
    openUrl: () => {},
    changed: () => {},
    async request(request: { op: string; name?: string }) {
      world.requests.push(request.op === "agent-apps" ? request.op : `${request.op}:${request.name}`);
      if (request.op === "agent-apps") return reply({ apps: world.listed, management: "local" });
      const found = world.listed.find(item => item.name === request.name)!;
      const installing = request.op === "agent-app-install";
      const state = installing ? (request.name === "claude" ? "signed-out" : "installed") : "signed-in";
      return reply({ app: { ...found, state }, ...(installing && world.service ? { serviceRefresh: world.service } : {}) });
    },
  };
  const dom = new JSDOM("<main></main>", { runScripts: "outside-only", url: "http://localhost" });
  dom.window.__TAURI_INTERNALS__ = { transformCallback: () => 1, unregisterCallback() {}, async invoke() { throw new Error("no native call is expected"); } };
  dom.window.eval(`${await panelBundle()};globalThis.agentApps = agentApps;`);
  const panel = new dom.window.agentApps.AgentApps(host);
  const doc = dom.window.document as Document;
  const list = doc.createElement("ul"), message = doc.createElement("p"), refresh = doc.createElement("button");
  const shown = (): string => { panel.renderPanel(list, message, refresh); return message.textContent ?? ""; };
  await panel.load();
  return { dom, panel, world, shown };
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
