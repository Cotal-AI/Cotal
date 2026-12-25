import { test } from "node:test";
import assert from "node:assert/strict";
import { appStatus, installedMessage, orderedApps, otherCopyMessage, parseApps, refusalDetail, signInUrl, suggestedApp, type AgentApp } from "../src/agent-apps-model.ts";
import { DaemonRefusal } from "../src/model.ts";

const app = (name: string, state: AgentApp["state"], extra: Partial<AgentApp> = {}): AgentApp => ({ name, title: name.toUpperCase(), maker: "Maker", state, install: { source: `${name}.example` }, ...extra });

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

test("a row says where each app stands and offers the one next step", () => {
  const rows: [AgentApp, string, string, string | undefined][] = [
    [app("claude", "signed-in", { version: "2.1.332" }), "ready", "Signed in, version 2.1.332", undefined],
    [app("claude", "signed-out", { version: "2.1.332" }), "warn", "Installed, version 2.1.332, not signed in", "sign-in"],
    [app("claude", "auth-unknown"), "warn", "Cotal couldn't check whether you're signed in.", "check"],
    [app("claude", "missing"), "missing", "Not installed", "install"],
    [app("claude", "missing", { install: undefined }), "off", "Not installed", "download"],
    [app("thirdparty", "missing", { install: undefined }), "off", "Not installed", undefined],
    [app("pi", "missing", { install: { source: "pi.dev", needs: ["npm"] } }), "off", "Not installed", undefined],
    [app("jcode", "installed"), "installed", "Installed", undefined],
    [app("codex", "signed-in", { pendingCodexUpdate: "C:\\Codex" }), "warn", "The Codex update isn't finished.", "replace"],
  ];
  for (const [row, tone, text, action] of rows) {
    const shown = appStatus(row, "win32");
    assert.deepEqual([shown.tone, shown.text, shown.action?.kind], [tone, text, action], `${row.name} ${row.state}`);
  }
  assert.equal(appStatus(app("claude", "missing", { install: undefined }), "win32").note, "Cotal can’t install it on Windows. Install it yourself, then check again.");
  assert.equal(appStatus(app("pi", "missing", { install: { source: "pi.dev", needs: ["npm"] } }), "linux").note, "Install npm first.");
});

test("a command that only its maker's desktop app brings says so, and asks for a sign-in where that app keeps its own", () => {
  const claude = { desktopApp: "Claude", version: "2.1.340" }, codex = { desktopApp: "ChatGPT", version: "0.180.0" };
  const said = (row: AgentApp) => { const { tone, text, note, action } = appStatus(row, "win32"); return [tone, text, note, action?.kind]; };
  assert.deepEqual(said(app("claude", "signed-out", claude)), ["warn", "Comes with the Claude app, version 2.1.340, not signed in", "The Claude app keeps its own sign-in, so sign in here once.", "sign-in"]);
  assert.deepEqual(said(app("claude", "signed-in", claude)), ["ready", "Comes with the Claude app, version 2.1.340, signed in", undefined, undefined]);
  assert.deepEqual(said(app("codex", "signed-out", codex)), ["warn", "Comes with the ChatGPT app, version 0.180.0, not signed in", undefined, "sign-in"]);
  assert.deepEqual(said(app("codex", "signed-in", codex)), ["ready", "Comes with the ChatGPT app, version 0.180.0, signed in", undefined, undefined]);
});

test("only Cotal's own Hermes row speaks of uv", () => {
  const hermes = app("hermes", "installed", { title: "Hermes", version: "0.9.1", missing: ["uv"] });
  assert.equal(appStatus(hermes, "linux").text, "uv is installed, version 0.9.1");
  assert.equal(appStatus({ ...hermes, package: "someone-hermes" }, "linux").text, "Installed, version 0.9.1");
  assert.equal(appStatus({ ...hermes, state: "missing" }, "linux").note, "Cotal installs uv from hermes.example.");
});

test("a ready app whose own chats aren't set up offers that too", () => {
  const chats = (...states: ("ok" | "warn" | "off")[]) => ({ title: "Your chats", setup: true as const, rows: states.map(state => ({ action: "connector" as const, label: "x", state, text: "" })) });
  for (const [states, action] of [[["ok", "ok"], undefined], [["off", "off"], "chats"], [["ok", "off"], "chats"], [["warn"], "chats"], [[], "chats"]] as const)
    assert.equal(appStatus(app("claude", "signed-in", { chats: chats(...states) }), "linux").action?.kind, action, states.join());
});

test("a refusal keeps the installer's last lines, and only a text is one", () => {
  assert.equal(refusalDetail(new DaemonRefusal("X", "y", undefined, undefined, "curl: no route" as never)), "curl: no route");
  for (const detail of [undefined, " ", { a: 1 }]) assert.equal(refusalDetail(new DaemonRefusal("X", "y", undefined, undefined, detail as never)), undefined);
  assert.equal(refusalDetail(new Error("y")), undefined);
});

test("another copy that runs the service is named", () => {
  assert.match(otherCopyMessage({ kind: "app" }), /\(the Cotal app\)/);
  assert.match(otherCopyMessage({ kind: "cli" }, { title: "Codex", uv: false }), /^Codex is installed\. Another copy of Cotal runs the background service \(a command-line install of Cotal\), so Codex can't be used yet\.$/);
});
