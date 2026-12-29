import { test } from "node:test";
import assert from "node:assert/strict";
import { appStatus, finishedMessage, installerLine, orderedApps, otherCopyMessage, parseApps, refusalDetail, pickupOf, signInUrl, suggestedApp, type AgentApp } from "../src/agent-apps-model.ts";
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

test("no removal is offered for OpenCode, whose uninstaller can leave its program behind", () => {
  const offers = { update: true, remove: true, removeAfterUpdate: true } as const, version = "2.1.2";
  const given = [app("opencode", "installed", { ...offers, version }), app("codex", "installed", offers), app("opencode", "installed", { ...offers, package: "cotal-connector-other" })];
  const [ours, codex, other] = parseApps({ apps: given });
  assert.deepEqual(ours, app("opencode", "installed", { update: true, version }));
  assert.deepEqual([codex, other], given.slice(1), "every other row keeps what the service offers");
});

test("sign-in pages are only https addresses the CLI printed", () => {
  assert.equal(signInUrl("https://claude.ai/oauth/authorize?code=true&state=abc"), "https://claude.ai/oauth/authorize?code=true&state=abc");
  assert.equal(signInUrl("If the browser didn't open, visit: https://auth.openai.com/x \"quoted\""), "https://auth.openai.com/x");
  assert.equal(signInUrl("http://localhost:1455/callback"), undefined);
  assert.equal(signInUrl("Opening browser to sign in…"), undefined);
});

test("an installer's line is shown without its pictures", () => {
  for (const [said, shown] of [["✅ Installation complete!", "Installation complete!"], ["√ Claude Code successfully installed!", "Claude Code successfully installed!"], ["⚠️  Not on PATH", "Not on PATH"], ["██████░░░░ 60%", "60%"], ["⠋ Fetching…", "Fetching…"], ["Größe: 12 MB → C:\\Codex", "Größe: 12 MB → C:\\Codex"], ["🎉", ""]])
    assert.equal(installerLine(said!), shown);
});

test("what finished is worked out from what is known now", () => {
  const service = { management: "service" } as const, pi = app("pi", "installed", { title: "Pi" }), codex = app("codex", "signed-in", { title: "Codex" }), hermes = app("hermes", "installed", { title: "Hermes" });
  const cases: [Parameters<typeof finishedMessage>, string][] = [
    [[pi, { did: "installed" }, service], "Pi is installed."],
    [[codex, { did: "installed", pathAdded: "your user PATH" }, service], "Codex is installed. Cotal added its folder to your user PATH."],
    [[pi, { did: "installed" }, { ...service, wait: "agents-running" }], "Pi is installed. Your spaces can use it once the running agents finish."],
    [[pi, { did: "installed" }, { ...service, wait: "unconfirmed" }], "Pi is installed. Cotal couldn't confirm that the background service can use it. Choose Check again."],
    [[pi, { did: "installed" }, { ...service, wait: "apps-changing" }], "Pi is installed. Your spaces can use it once Cotal is done with the other agent apps."],
    [[pi, { did: "installed" }, { management: "local", wait: "agents-running" }], "Pi is installed."],
    [[hermes, { did: "installed" }, { ...service, wait: "agents-running" }], "uv is installed. The background service can’t pick it up while agents are running."],
    [[codex, { did: "updated" }, service], "Codex is updated."],
    [[codex, { did: "signed in" }, service], "Codex is signed in."],
    [[codex, { did: "signed in", pathAdded: "your user PATH" }, { management: "local" }], "Codex is ready. Cotal added its folder to your user PATH."],
    [[codex, { did: "signed in", found: true }, service], "Codex is ready."],
    [[codex, { did: "signed in", found: true }, { management: "other-copy", owner: { kind: "cli" } }], "Codex is signed in."],
    [[codex, { did: "signed in" }, { ...service, wait: "agents-running" }], "Codex is signed in. Your spaces can use it once the running agents finish."],
    [[codex, { did: "signed in" }, { management: "other-copy", owner: { kind: "cli" } }], "Codex is signed in."],
    // Something is in the way of its agents, for sure or maybe, so nothing is promised.
    ...[{ reason: "x", setting: "windows-developer-mode" as const }, { reason: "x" }].flatMap(obstacle => [
      [[{ ...codex, obstacle }, { did: "signed in" }, { management: "local" }], "Codex is signed in."],
      [[{ ...codex, obstacle }, { did: "signed in", found: true, pathAdded: "your user PATH" }, service], "Codex is signed in. Cotal added its folder to your user PATH."],
      [[{ ...codex, obstacle }, { did: "signed in" }, { ...service, wait: "agents-running" }], "Codex is signed in."],
      [[{ ...codex, obstacle }, { did: "chats" }, service], "Codex is set up for your chats."],
    ] as [Parameters<typeof finishedMessage>, string][]),
    [[codex, { did: "chats" }, service], "Codex is set up for your chats."],
    [[codex, { did: "chats", space: "Acme" }, service], "Codex is set up for your chats. Open a new chat to see whether it reaches Acme."],
  ];
  for (const [given, text] of cases) assert.equal(finishedMessage(...given), text);
  for (const [said, meant] of [[{ state: "refreshed" }, {}], [{ state: "pending", reason: "agents-running" }, { wait: "agents-running" }], [{ state: "pending", reason: "generation-pending" }, { wait: "unconfirmed" }], [{ state: "pending" }, { wait: "unconfirmed" }], [undefined, undefined], [{}, undefined]] as const)
    assert.deepEqual(pickupOf(said), meant);
});

test("a row says where each app stands and offers the one next step", () => {
  const rows: [AgentApp, string, string, string | undefined][] = [
    [app("claude", "signed-in", { version: "2.1.332" }), "ready", "Signed in, version 2.1.332", undefined],
    [app("claude", "signed-out", { version: "2.1.332" }), "warn", "Installed, version 2.1.332, not signed in", "sign-in"],
    [app("claude", "auth-unknown"), "warn", "Installed. Cotal couldn't check whether you're signed in.", "check"],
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

test("a row says when Cotal uses the desktop app's copy, and when it can't tell whether there is one", () => {
  const unread = "/x/claude-code can't be read (EACCES)", why = "The Claude desktop app may bring it, but /x/claude-code can't be read (EACCES).", unknown = "Cotal can't tell whether it's installed.";
  for (const [row, tone, text, copy, action] of [
    [app("claude", "signed-out", { version: "2.1.340", desktopApp: "Claude" }), "warn", "Installed, version 2.1.340, not signed in", "Cotal uses the copy inside the Claude desktop app.", "sign-in"],
    [app("codex", "signed-in", { version: "0.180.0", desktopApp: "ChatGPT" }), "ready", "Signed in, version 0.180.0", "Cotal uses the copy inside the ChatGPT desktop app.", undefined],
    [app("codex", "missing", { unread, desktopApp: "ChatGPT" }), "warn", unknown, why.replace("Claude", "ChatGPT"), "install"],
    [app("claude", "missing", { unread, desktopApp: "Claude" }), "warn", unknown, why, "install"],
    [app("claude", "missing", { unread }), "warn", unknown, why, "install"],
    [app("claude", "missing", { unread, install: undefined }), "warn", unknown, why, "download"],
    [app("claude", "missing", { unread, install: { source: "claude.ai", needs: ["curl"] } }), "warn", unknown, why, undefined],
    [app("claude", "missing"), "missing", "Not installed", undefined, "install"],
    [app("claude", "signed-in"), "ready", "Signed in", undefined, undefined],
  ] as const) {
    const shown = appStatus(row, "linux");
    assert.deepEqual([shown.tone, shown.text, shown.copy, shown.action?.kind], [tone, text, copy, action], JSON.stringify(row));
  }
});

test("an app whose agents can't start on this system offers nothing, installed or not", () => {
  const jcode = app("jcode", "missing", { title: "Jcode", unmanaged: "never" }), hermes = app("hermes", "missing", { title: "Hermes", unmanaged: "terminal" });
  for (const [row, text] of [[jcode, "Cotal can't run Jcode agents on Windows. The other apps in this list don't need it."], [{ ...jcode, state: "installed", version: "1.11.7" }, "Cotal can't run Jcode agents on Windows. The other apps in this list don't need it."], [hermes, "On Windows, Cotal can't start Hermes agents. Start them yourself in a terminal."]] as [AgentApp, string][])
    assert.deepEqual(appStatus(row, "win32"), { tone: "off", text });
  assert.equal(appStatus({ ...jcode, unmanaged: undefined }, "win32").action?.kind, "install", "control");
  assert.equal(suggestedApp([jcode, hermes]), undefined, "and it is never the one to begin with");
});

test("a sign-in that its agents can't use isn't ready, and neither is one that nobody could check", () => {
  const certain = { reason: "Windows doesn't let this account make the link.", setting: "windows-developer-mode" } as const, unclear = { reason: "Cotal couldn't check it." };
  for (const [state, obstacle, tone, action] of [
    ["signed-in", certain, "warn", undefined], ["signed-in", unclear, "installed", undefined], ["signed-in", undefined, "ready", undefined],
    ["installed", certain, "warn", undefined], ["installed", unclear, "installed", undefined],
    ["signed-out", certain, "warn", "sign-in"], ["auth-unknown", unclear, "warn", "check"],
  ] as const) {
    const shown = appStatus(app("codex", state, obstacle ? { obstacle } : {}), "win32");
    assert.deepEqual([shown.tone, shown.obstacle, shown.action?.kind], [tone, obstacle, action], `${state} ${JSON.stringify(obstacle)}`);
  }
  // The way to the setting is a page of Windows, and only this one is known.
  const other = { reason: certain.reason, setting: "another" as string as "windows-developer-mode" };
  for (const [platform, obstacle] of [["darwin", certain], ["linux", certain], ["win32", other]] as const) for (const state of ["signed-in", "installed"] as const) {
    const shown = appStatus(app("codex", state, { obstacle }), platform);
    assert.deepEqual([shown.tone, shown.obstacle], ["installed", { reason: certain.reason }], `${platform} ${obstacle.setting} ${state}`);
  }
  // What an administrator can run is as certain, on every system.
  const allowed = { reason: "This system doesn't let Codex make its sandbox.", command: { run: "sudo a", effect: "It allows it.", undo: "sudo b" } };
  for (const state of ["signed-in", "installed", "signed-out"] as const) {
    const shown = appStatus(app("codex", state, { obstacle: allowed }), "linux");
    assert.deepEqual([shown.tone, shown.obstacle], ["warn", allowed], state);
  }
  // Another step comes first there, and it says nothing about starting agents.
  assert.equal(appStatus(app("codex", "signed-in", { obstacle: certain, pendingCodexUpdate: "C:\\Codex" }), "win32").obstacle, undefined);
});

test("only Cotal's own Hermes row speaks of uv", () => {
  const hermes = app("hermes", "installed", { title: "Hermes", version: "0.9.1", missing: ["uv"] });
  assert.equal(appStatus(hermes, "linux").text, "uv is installed, version 0.9.1");
  assert.equal(appStatus({ ...hermes, package: "someone-hermes" }, "linux").text, "Installed, version 0.9.1");
  assert.equal(appStatus({ ...hermes, state: "missing" }, "linux").note, "Cotal installs uv from hermes.example.");
});

test("how the person's own chats stand is said where Cotal can tell or change it, and the setup is offered where it can run", () => {
  const chats = (states: readonly ("ok" | "warn" | "off")[], setup = true) => ({ title: "Your chats", ...(setup ? { setup: true as const } : {}), rows: states.map(state => ({ action: "connector" as const, label: "x", state, text: "" })) });
  for (const [states, note, action] of [
    [["ok", "ok"], "Cotal is set up in the chats you open yourself.", undefined], [["off", "off"], "Cotal isn't set up in the chats you open yourself.", "chats"], [["ok", "off"], "Cotal's setup in the chats you open yourself needs attention.", "chats"],
    [["warn"], "Cotal's setup in the chats you open yourself needs attention.", "chats"], [[], "Cotal can't tell whether it's set up in the chats you open yourself.", "chats"],
  ] as const) {
    const shown = appStatus(app("claude", "signed-in", { chats: chats(states) }), "linux"), without = appStatus(app("claude", "signed-in", { chats: chats(states, false) }), "linux");
    // That Cotal can't tell is said only beside the button that helps with it.
    const told = states.length ? note : undefined, signedOut = appStatus(app("claude", "signed-out", { chats: chats(states) }), "linux");
    assert.deepEqual([shown.note, shown.action?.kind, without.note, without.action], [note, action, told, undefined], states.join());
    assert.deepEqual([signedOut.note, signedOut.action?.kind], [told, "sign-in"], "the sign-in comes first");
  }
  assert.equal(appStatus(app("claude", "signed-in"), "linux").note, undefined);
});

test("a refusal keeps the installer's last lines, and only a text is one", () => {
  assert.equal(refusalDetail(new DaemonRefusal("X", "y", undefined, undefined, "curl: no route" as never)), "curl: no route");
  assert.equal(refusalDetail(new DaemonRefusal("X", "y", undefined, undefined, { recovery: "check-again", output: "curl: no route" })), "curl: no route", "also beside what else the refusal says");
  for (const detail of [undefined, " ", { a: 1 }, { output: 3 }]) assert.equal(refusalDetail(new DaemonRefusal("X", "y", undefined, undefined, detail as never)), undefined);
  assert.equal(refusalDetail(new Error("y")), undefined);
});

test("another copy that runs the service is named", () => {
  assert.equal(otherCopyMessage({ kind: "app" }), "Another copy of Cotal runs the background service (the Cotal app). You can install agent apps here. If your spaces don't find a new one, choose Use this app.");
  assert.equal(otherCopyMessage({ kind: "cli" }, { title: "Codex", uv: false }), "Codex is installed. Another copy of Cotal runs the background service (a command-line install of Cotal). If your spaces don't find it, choose Use this app.");
  assert.match(otherCopyMessage({ kind: "cli" }, { title: "Hermes", uv: true }), /^uv is installed\. .* If your spaces don't find Hermes, choose Use this app\.$/);
});
