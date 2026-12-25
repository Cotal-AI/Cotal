import assert from "node:assert/strict";
import { test } from "node:test";
import { appStatus, type AgentApp } from "../src/agent-apps-model.ts";
import { DaemonRefusal } from "../src/model.ts";
import { refused, settle, started, type Stage } from "./stage.ts";

const app = (name: string, title: string, state: AgentApp["state"], more: Partial<AgentApp> = {}): AgentApp => ({ name, title, state, install: { source: `${name}.example` }, ...more });
const claude = app("claude", "Claude Code", "missing"), codex = app("codex", "Codex", "missing"), pi = app("pi", "pi", "missing");
const list = (...apps: AgentApp[]) => ({ management: "service", apps: apps as unknown as Record<string, unknown>[] });
const open = (context: Parameters<typeof started>[0], ...apps: AgentApp[]) => started(context, undefined, it => { it.replies["agent-apps"] = list(...apps); });
const said = (it: Stage, name: string) => it.app.apps.get().done[name]?.text;
const states = (it: Stage) => Object.fromEntries((it.app.apps.get().apps ?? []).map(item => [item.name, item.state]));
const installing = (it: Stage, name: string) => it.asked.find(item => item.body.op === "agent-app-install" && item.body.name === name && !item.answered)!;

test("three apps install at once, each on its own row, and one that is cancelled leaves the others alone", async context => {
  const it = await open(context, claude, codex, pi), { apps, operations } = it.app;
  it.replies["agent-app-install"] = undefined;
  for (const item of [claude, codex, pi]) void apps.install(item);
  await settle();
  assert.deepEqual(it.sent("agent-app-install"), [{ op: "agent-app-install", name: "claude" }, { op: "agent-app-install", name: "codex" }, { op: "agent-app-install", name: "pi" }]);
  installing(it, "codex").tell({ event: "agent-app-progress", line: "Downloading 40%" });
  installing(it, "codex").tell({ event: "agent-app-progress", line: "🎉" });
  assert.deepEqual(["claude", "codex", "pi"].map(name => operations.of(`app:${name}`)?.line), [undefined, "Downloading 40%", undefined]);
  const third = installing(it, "pi");
  operations.end("app:pi");
  await settle();
  assert.equal(third.stopped, true);
  assert.deepEqual(["claude", "codex", "pi"].map(name => it.state(`app:${name}`)), ["running", "running", undefined]);
  it.replies["agent-apps"] = list(claude, { ...codex, state: "signed-in" }, pi);
  installing(it, "codex").answer({ app: { ...codex, state: "signed-in" }, serviceRefresh: { state: "refreshed" } });
  await settle();
  assert.equal(it.state("app:codex"), undefined);
  assert.equal(states(it).codex, "signed-in");
  assert.equal(said(it, "codex"), "Codex is installed.");
  assert.equal(it.state("app:claude"), "running");
});

test("checking again works while an install runs, and the install goes on", async context => {
  const it = await open(context, claude, codex), { apps } = it.app;
  it.replies["agent-app-install"] = undefined;
  void apps.install(claude);
  await settle();
  it.replies["agent-apps"] = list(claude, { ...codex, state: "installed" });
  await apps.check();
  assert.deepEqual(it.sent("agent-apps").at(-1), { op: "agent-apps", refresh: true });
  assert.equal(states(it).codex, "installed");
  assert.equal(it.state("app:claude"), "running");
  it.replies["agent-apps"] = undefined;
  void apps.check();
  await settle();
  it.app.operations.end("apps");
  await settle();
  assert.equal(it.last("agent-apps").stopped, true, "a check can be cancelled as well");
  assert.equal(it.state("apps"), undefined);
});

test("a stopped install shows what it had already done, and one whose end nobody saw says so", async context => {
  const it = await open(context, claude), { apps, operations } = it.app;
  it.replies["agent-app-install"] = undefined;
  const stopped = apps.install(claude);
  await settle();
  it.replies["agent-apps"] = list({ ...claude, state: "signed-out" });
  operations.end("app:claude");
  await stopped;
  await settle();
  assert.equal(it.state("app:claude"), undefined);
  assert.equal(states(it).claude, "signed-out", "what is on the computer by now");
  const unseen = apps.install(claude);
  await settle();
  it.last("agent-app-install").answer(refused("OPERATION_UNKNOWN", { message: "Cotal stopped waiting." }));
  await unseen;
  assert.equal(it.state("app:claude"), "failed");
  assert.equal((operations.of("app:claude")!.error as DaemonRefusal).code, "OPERATION_UNKNOWN");
});

test("a failed install keeps what the installer said, and Try again installs again", async context => {
  const it = await open(context, claude), { apps, operations } = it.app;
  it.replies["agent-app-install"] = refused("OPERATION_FAILED", { message: "the installer stopped with exit code 1", native: { code: "INSTALLER_FAILED", detail: "curl: (56) connection reset" as never } });
  await apps.install(claude);
  assert.equal(it.state("app:claude"), "failed");
  assert.equal((operations.of("app:claude")!.error as DaemonRefusal).detail as unknown, "curl: (56) connection reset");
  it.replies["agent-app-install"] = { app: { ...claude, state: "signed-in" } };
  it.replies["agent-apps"] = list({ ...claude, state: "signed-in" });
  operations.again("app:claude");
  await settle();
  assert.equal(it.state("app:claude"), undefined);
  assert.equal(states(it).claude, "signed-in");
});

test("an install that ends signed out goes on to sign in, and that can be cancelled too", async context => {
  const it = await open(context, claude), { apps, operations } = it.app, out = { ...claude, state: "signed-out" as const };
  it.replies["agent-app-install"] = { app: out };
  it.replies["agent-apps"] = list(out);
  it.replies["agent-app-sign-in"] = undefined;
  void apps.install(claude);
  await settle();
  assert.deepEqual([operations.of("app:claude")?.label, operations.of("app:claude")?.line], ["Signing in to Claude Code…", "Finish signing in in your browser."]);
  it.last("agent-app-sign-in").tell({ event: "agent-app-progress", line: "Opening https://claude.ai/oauth/authorize?code=true" });
  assert.equal(apps.get().pages.claude, "https://claude.ai/oauth/authorize?code=true");
  apps.openPage("claude");
  assert.deepEqual(it.called("open_browser"), [{ url: "https://claude.ai/oauth/authorize?code=true" }]);
  operations.end("app:claude");
  await settle();
  assert.equal(it.last("agent-app-sign-in").stopped, true);
  assert.equal(it.state("app:claude"), undefined);
  assert.equal(apps.get().pages.claude, undefined);
  assert.deepEqual([said(it, "claude"), appStatus(apps.get().apps![0]!, "linux").text, appStatus(apps.get().apps![0]!, "linux").action?.label], [undefined, "Installed, not signed in", "Sign in"], "the row says how it stands");
});

test("what an install still waits for is said above the list, and stays on its row after the sign-in", async context => {
  const it = await open(context, claude), { apps } = it.app, out = { ...claude, state: "signed-out" as const }, signedIn = { ...claude, state: "signed-in" as const };
  it.replies["agent-app-install"] = { app: out, serviceRefresh: { state: "pending", reason: "apps-changing" } };
  it.replies["agent-app-sign-in"] = () => { it.replies["agent-apps"] = list(signedIn); return { app: signedIn }; };
  await apps.install(claude);
  assert.equal(apps.notice(), "Your spaces can use the new apps once the other installs finish.");
  assert.equal(said(it, "claude"), "Claude Code is signed in. Your spaces can use it once the other installs finish.");
  it.replies["agent-app-install"] = { app: out, serviceRefresh: { state: "refreshed" } };
  await apps.install(claude);
  assert.deepEqual([apps.notice(), said(it, "claude")], [undefined, "Claude Code is ready."]);
});

test("a failed sign-in after an install tries only the sign-in again", async context => {
  const it = await open(context, claude), out = { ...claude, state: "signed-out" as const };
  it.replies["agent-app-install"] = { app: out };
  it.replies["agent-apps"] = list(out);
  it.replies["agent-app-sign-in"] = refused("OPERATION_FAILED", { message: "the browser was closed" });
  await it.app.apps.install(claude);
  assert.deepEqual([it.state("app:claude"), it.app.operations.of("app:claude")?.failure], ["failed", "You're not signed in to Claude Code"]);
  it.app.operations.again("app:claude");
  await settle();
  assert.deepEqual([it.sent("agent-app-install").length, it.sent("agent-app-sign-in").length], [1, 2]);
});

test("a sign-in that ends without one is a failure", async context => {
  const out = { ...claude, state: "signed-out" as const }, it = await open(context, out);
  it.replies["agent-app-sign-in"] = { app: out };
  await it.app.apps.signIn(out);
  assert.equal(it.state("app:claude"), "failed");
  assert.match((it.app.operations.of("app:claude")!.error as Error).message, /still says it is signed out/);
  it.replies["agent-app-sign-in"] = { app: { ...out, state: "signed-in" } };
  it.replies["agent-apps"] = list({ ...out, state: "signed-in" });
  it.app.operations.again("app:claude");
  await settle();
  assert.equal(said(it, "claude"), "Claude Code is signed in.", "a sign-in doesn't know whether the spaces have found the app");
  it.replies["agent-apps"] = { ...list({ ...out, state: "signed-in" }), management: "local" };
  await it.app.apps.signIn(out);
  assert.equal(said(it, "claude"), "Claude Code is ready.", "without a service there is nobody to find it");
});

test("what finished is said for as long as the app stays what it was then", async context => {
  const it = await open(context, claude), { apps } = it.app, installed = { ...claude, state: "installed" as const };
  it.replies["agent-app-install"] = { app: installed };
  const install = async (then: AgentApp) => { it.replies["agent-apps"] = list(then); await apps.install(claude); return said(it, "claude"); };
  assert.equal(await install(installed), "Claude Code is installed.");
  await apps.check();
  assert.equal(said(it, "claude"), "Claude Code is installed.");
  it.replies["agent-apps"] = list(claude);
  await apps.check();
  assert.equal(said(it, "claude"), undefined, "it is gone from this computer");
  assert.equal(await install(claude), undefined, "the list that follows doesn't find it");
  assert.equal(await install(installed), "Claude Code is installed.");
  it.replies["agent-app-install"] = refused("OPERATION_FAILED", { message: "no" });
  await apps.install(codex);
  it.replies["agent-apps"] = list({ ...installed, package: "someone-claude" }, codex);
  await apps.check();
  assert.deepEqual([said(it, "claude"), it.state("app:codex")], [undefined, "failed"], "another connector took the name");
  it.replies["agent-apps"] = list(installed, { ...codex, package: "someone-codex" });
  await apps.check();
  assert.equal(it.state("app:codex"), undefined, "a failure is about the app it happened to");
});

test("chats count as set up only when their own rows say so", async context => {
  const chats = (state: "ok" | "off") => ({ title: "Your chats", setup: true as const, rows: [{ action: "connector" as const, label: "x", state, text: "" }] });
  const before = { ...claude, state: "signed-in" as const, chats: chats("off") }, it = await open(context, before), { apps } = it.app;
  it.replies["agent-app-setup"] = { app: before };
  await apps.setUpChats(before);
  assert.deepEqual([it.state("app:claude"), said(it, "claude")], [undefined, undefined]);
  it.replies["agent-app-setup"] = { app: { ...before, chats: chats("ok") } };
  it.replies["agent-apps"] = list({ ...before, chats: chats("ok") });
  await apps.setUpChats(before);
  assert.equal(said(it, "claude"), "Claude Code is set up for your chats.");
});

test("a failure that asks for a fresh look only reads the list", async context => {
  const it = await open(context, codex), { apps, operations } = it.app;
  it.replies["agent-app-install"] = refused("OPERATION_FAILED", { message: "The older Codex moved. Choose Check again.", native: { code: "CODEX_REPLACE_FAILED", detail: { recovery: "check-again" } } });
  await apps.install(codex, true);
  assert.equal(it.state("app:codex"), "failed");
  operations.again("app:codex");
  await settle();
  assert.deepEqual([it.sent("agent-app-install").length, it.sent("agent-apps").at(-1), it.state("app:codex")], [1, { op: "agent-apps", refresh: true }, undefined]);
});

test("an older Codex is replaced only after the person says so", async context => {
  const it = await open(context, codex), { apps } = it.app;
  it.replies["agent-app-install"] = body => body.replace ? { app: { ...codex, state: "signed-in" } } : refused("OPERATION_FAILED", { native: { code: "CODEX_REPLACE_REQUIRED", detail: { folder: "C:\\Codex" } } });
  await apps.install(codex);
  assert.equal(it.state("app:codex"), undefined, "a question is not a failure");
  assert.deepEqual(apps.get().replace, { codex: "C:\\Codex" });
  assert.deepEqual(appStatus(codex, "win32", apps.get().replace.codex).action, { kind: "replace", label: "Update Codex" });
  it.replies["agent-apps"] = list({ ...codex, state: "signed-in" });
  await apps.install(codex, true);
  assert.deepEqual(it.sent("agent-app-install"), [{ op: "agent-app-install", name: "codex" }, { op: "agent-app-install", name: "codex", replace: true }]);
  assert.deepEqual(apps.get().replace, {});
});

test("a Codex update that didn't work keeps its folder, and the button tries the update again", async context => {
  const it = await open(context, codex), { apps, operations } = it.app;
  it.replies["agent-app-install"] = body => refused("OPERATION_FAILED", { native: { code: body.replace ? "CODEX_REPLACE_FAILED" : "CODEX_REPLACE_REQUIRED", detail: body.replace ? { recovery: "folder", output: "access denied" } : { folder: "C:\\Codex" } } });
  await apps.install(codex);
  await apps.install(codex, true);
  assert.deepEqual([it.state("app:codex"), apps.get().replace], ["failed", { codex: "C:\\Codex" }], "the person has to move files out of it first");
  it.replies["agent-apps"] = list({ ...codex, state: "signed-in" });
  it.replies["agent-app-install"] = { app: { ...codex, state: "signed-in" } };
  operations.again("app:codex");
  await settle();
  assert.deepEqual(it.sent("agent-app-install").at(-1), { op: "agent-app-install", name: "codex", replace: true });
  assert.deepEqual([it.state("app:codex"), apps.get().replace], [undefined, {}]);
});

test("a list that was asked for before a change never puts the older state back", async context => {
  const it = await open(context, claude), { apps } = it.app;
  it.replies["agent-apps"] = undefined;
  void apps.load();
  const older = it.last("agent-apps");
  it.replies["agent-app-install"] = { app: { ...claude, state: "signed-in" } };
  void apps.install(claude);
  await settle();
  older.answer(list(claude));
  await settle();
  assert.equal(states(it).claude, "signed-in");
});

test("a list that can't be read says so once, and keeps the one that was there", async context => {
  const it = await started(context, undefined, given => { given.replies["agent-apps"] = refused("OPERATION_FAILED", { message: "no" }); }), { apps } = it.app;
  assert.ok(apps.get().error);
  it.replies["agent-apps"] = list(claude);
  await apps.check();
  assert.equal(apps.get().error, undefined);
  it.replies["agent-apps"] = refused("OPERATION_FAILED", { message: "no" });
  await apps.open();
  assert.equal(apps.get().error, undefined);
  assert.equal(states(it).claude, "missing");
});

test("a list that is still checking the service is read again by itself until it knows", async context => {
  const checking = { management: "checking", apps: [claude] as unknown as Record<string, unknown>[] };
  const it = await started(context, undefined, given => { given.replies["agent-apps"] = checking; }), { apps } = it.app;
  assert.equal(apps.notice(), "Checking the background service…");
  const reads = it.sent("agent-apps").length;
  await it.pass(3_000);
  assert.equal(it.sent("agent-apps").length, reads + 1);
  it.replies["agent-apps"] = refused("OPERATION_FAILED", { message: "no" });
  await it.pass(3_000);
  assert.equal(apps.notice(), "Checking the background service…", "a read that failed is not the end of it");
  it.replies["agent-apps"] = list(claude);
  await it.pass(3_000);
  assert.equal(apps.notice(), undefined);
  await it.pass(30_000);
  assert.equal(it.sent("agent-apps").length, reads + 3, "nothing is read once it is known");
});

test("another copy's service is said above the list, and the person can move it to this app", async context => {
  const other = { management: "other-copy", serviceOwner: { kind: "cli" }, apps: [claude] as unknown as Record<string, unknown>[] };
  const it = await started(context, undefined, given => { given.replies["agent-apps"] = other; }), { apps, fixes } = it.app;
  assert.equal(apps.notice(), "Another copy of Cotal runs the background service (a command-line install of Cotal). You can install agent apps here. If your spaces don't find a new one, choose Use this app.");
  assert.equal(it.sent("repair-plan").length, 2, "once as the window opens, and again as soon as the list names the other copy");
  it.replies["repair-plan"] = { digest: "1".repeat(64), steps: [{ step: "service-owner", outcome: "fix", consent: "takeover", found: "Another copy of Cotal runs the background service.", owner: { kind: "cli" }, agents: [{ space: "acme", name: "writer", application: "Codex" }] }] };
  it.app.takeOver();
  await settle();
  assert.deepEqual([fixes.of()?.asking, fixes.of()?.question?.map(part => part.items)], [true, [["writer (Codex) in acme"]]], "agents would stop, so it asks first");
  assert.deepEqual(it.sent("repair-apply"), []);
  it.replies["repair-apply"] = () => { it.replies["agent-apps"] = list(claude); it.replies["repair-plan"] = { digest: "2".repeat(64), steps: [] }; return { steps: [], repaired: true, remaining: [] }; };
  await fixes.choose();
  await settle();
  assert.deepEqual(it.sent("repair-apply"), [{ op: "repair-apply", digest: "1".repeat(64), consent: ["takeover"] }]);
  assert.equal(apps.notice(), undefined, "the list is read again and can be changed now");
});

test("a refused change says above the list who runs the service", async context => {
  const it = await open(context, claude);
  it.replies["agent-app-install"] = refused("CONFLICT", { native: { code: "APP_FOREGROUND" } });
  it.replies["agent-apps"] = undefined;
  await it.app.apps.install(claude);
  assert.match(it.app.apps.notice()!, /running without an installed background service/);
  assert.equal(it.state("app:claude"), "failed");
  it.last("agent-apps").answer(list(claude));
  await settle();
  assert.equal(it.app.apps.notice(), undefined, "until the list says otherwise");
});
