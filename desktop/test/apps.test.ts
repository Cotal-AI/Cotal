import assert from "node:assert/strict";
import { test } from "node:test";
import { appStatus, type AgentApp } from "../src/agent-apps-model.ts";
import { failureOf } from "../src/failures.ts";
import { DaemonRefusal } from "../src/model.ts";
import { account, agent, CLOUD, refused, seats, settle, started, working, type Stage } from "./stage.ts";

const app = (name: string, title: string, state: AgentApp["state"], more: Partial<AgentApp> = {}): AgentApp => ({ name, title, state, install: { source: `${name}.example` }, ...more });
const claude = app("claude", "Claude Code", "missing"), codex = app("codex", "Codex", "missing"), pi = app("pi", "pi", "missing");
const list = (...apps: AgentApp[]) => ({ management: "service", apps: apps as unknown as Record<string, unknown>[] });
const open = (context: Parameters<typeof started>[0], ...apps: AgentApp[]) => started(context, undefined, it => { it.replies["agent-apps"] = list(...apps); });
const row = (it: Stage, name: string) => it.app.apps.get().apps?.find(item => item.name === name);
const said = (it: Stage, name: string) => { const item = row(it, name); return item && it.app.apps.finished(item); };
const heard = (it: Stage) => it.app.operations.get().said?.text;
/** What was asked of the list since `from`: "read", or "pick up" where the service may restart for it. */
const lists = (it: Stage, from = 0) => it.sent("agent-apps").slice(from).map(body => body.refresh ? "pick up" : "read");
const states = (it: Stage) => Object.fromEntries((it.app.apps.get().apps ?? []).map(item => [item.name, item.state]));
const installing = (it: Stage, name: string) => it.asked.find(item => item.body.op === "agent-app-install" && item.body.name === name && !item.answered)!;

test("maintenance reports the verified version and cancellation leaves another row alone", async context => {
  const installed = { ...codex, state: "signed-in", update: true, remove: true, version: "1.0.0" } as const;
  const it = await open(context, claude, installed), { apps, operations } = it.app;
  it.replies["agent-app-install"] = it.replies["agent-app-update"] = undefined;
  void apps.install(claude);
  const update = apps.maintain(installed, "update");
  await settle();
  const asked = it.last("agent-app-update");
  operations.end("app:codex");
  await update;
  assert.equal(asked.stopped, true);
  assert.equal(it.state("app:claude"), "running");
  assert.equal(said(it, "codex"), undefined);

  it.replies["agent-app-update"] = { app: installed };
  await apps.maintain(installed, "update");
  assert.equal(said(it, "codex"), "Codex is now at version 1.0.0.");
  const updated = { ...installed, version: "1.1.0" };
  it.replies["agent-app-update"] = { app: updated };
  it.replies["agent-apps"] = list(claude, updated);
  await apps.maintain(installed, "update");
  assert.equal(said(it, "codex"), "Codex is now at version 1.1.0.");
  it.replies["agent-app-remove"] = { app: codex };
  it.replies["agent-apps"] = list(claude, codex);
  await apps.maintain(updated, "remove");
  assert.deepEqual(it.sent("agent-app-remove"), [{ op: "agent-app-remove", name: "codex" }]);
  assert.equal(said(it, "codex"), "Codex was removed from this computer.");
});

test("a removal that leaves another copy is done and says so, and one that says nothing of another copy isn't confirmed", async context => {
  const own = { ...app("opencode", "OpenCode", "installed"), update: true, remove: true, version: "2.6.7" } as const, { remove: _remove, ...other } = own;
  const it = await open(context, claude, own), { apps } = it.app;
  it.replies["agent-app-remove"] = { app: other };
  it.replies["agent-apps"] = list(claude, other);
  await apps.maintain(own, "remove");
  assert.deepEqual([said(it, "opencode"), it.state("app:opencode")], [undefined, "failed"]);
  it.replies["agent-apps"] = list(claude, own);
  await apps.load();
  it.replies["agent-app-remove"] = { app: other, otherCopy: true };
  it.replies["agent-apps"] = list(claude, other);
  await apps.maintain(own, "remove");
  assert.deepEqual([said(it, "opencode"), it.state("app:opencode"), row(it, "opencode")?.remove], ["Cotal's copy of OpenCode was removed. Another copy is still on this computer.", undefined, undefined]);
});

test("three apps install at once, each on its own row, and one that is cancelled leaves the others alone", async context => {
  const it = await open(context, claude, codex, pi), { apps, operations } = it.app;
  it.replies["agent-app-install"] = undefined;
  for (const item of [claude, codex, pi]) void apps.install(item);
  await settle();
  assert.deepEqual(it.sent("agent-app-install"), [{ op: "agent-app-install", name: "claude" }, { op: "agent-app-install", name: "codex" }, { op: "agent-app-install", name: "pi" }]);
  installing(it, "codex").tell({ event: "agent-app-progress", line: "Downloading 40%" });
  installing(it, "codex").tell({ event: "agent-app-progress", line: "🎉" });
  assert.deepEqual(["claude", "codex", "pi"].map(name => operations.of(`app:${name}`)?.line), ["Getting ready…", "Downloading 40%", "Getting ready…"], "a row has its line from the start, so its Cancel stays where it is");
  const third = installing(it, "pi");
  operations.end("app:pi");
  await settle();
  assert.equal(third.stopped, true);
  assert.deepEqual(["claude", "codex", "pi"].map(name => it.state(`app:${name}`)), ["running", "running", undefined]);
  assert.equal(heard(it), "Installing pi was stopped.", "a screen reader hears it, since the row only loses its progress");
  it.replies["agent-apps"] = list(claude, { ...codex, state: "signed-in" }, pi);
  installing(it, "codex").answer({ app: { ...codex, state: "signed-in" }, serviceRefresh: { state: "refreshed" } });
  await settle();
  assert.equal(it.state("app:codex"), undefined);
  assert.equal(states(it).codex, "signed-in");
  assert.deepEqual([said(it, "codex"), heard(it)], ["Codex is installed.", "Codex is installed."]);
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

test("a check clears only what had failed when it began, and the one on an app's own row nothing of another app", async context => {
  const unsure = { ...claude, state: "auth-unknown" as const }, it = await open(context, unsure, codex), { apps, operations } = it.app;
  it.replies["agent-app-install"] = it.replies["agent-apps"] = undefined;
  void apps.install(codex);
  void apps.check();
  await settle();
  const page = it.last("agent-apps");
  installing(it, "codex").answer(refused("OPERATION_FAILED", { message: "the installer stopped with exit code 1" }));
  await settle();
  page.answer(list(unsure, codex));
  it.last("agent-apps").answer(list(unsure, codex));
  await settle();
  assert.deepEqual([it.state("apps"), it.state("app:codex"), (operations.of("app:codex")?.error as Error | undefined)?.message], [undefined, "failed", "the installer stopped with exit code 1"], "it failed while the list was read");
  it.replies["agent-apps"] = list(unsure, codex);
  assert.equal(appStatus(row(it, "claude")!, "darwin").action?.kind, "check");
  await apps.check("claude");
  assert.equal(it.state("app:codex"), "failed", "the button on the row of Claude Code");
  await apps.check();
  assert.equal(it.state("app:codex"), undefined, "the page's own");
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

test("what the service still waits for is said above the list and on the row, and both go once it says that it found the app", async context => {
  const it = await open(context, claude), { apps } = it.app, out = { ...claude, state: "signed-out" as const }, signedIn = { ...claude, state: "signed-in" as const };
  it.replies["agent-app-install"] = { app: out, serviceRefresh: { state: "pending", reason: "apps-changing" }, pathAdded: "~/.zshrc" };
  it.replies["agent-app-sign-in"] = () => { it.replies["agent-apps"] = list(signedIn); return { app: signedIn }; };
  const before = it.sent("agent-apps").length;
  await apps.install(claude);
  await settle();
  assert.deepEqual(lists(it, before), ["read", "pick up"], "no other app is being changed any more, so the service is asked to find it");
  assert.equal(apps.notice(), "Your spaces can use the new apps once Cotal is done with the other agent apps.", "an answer that says nothing about it leaves it as it was");
  assert.equal(said(it, "claude"), "Claude Code is signed in. Your spaces can use it once Cotal is done with the other agent apps. Cotal added its folder to PATH in ~/.zshrc.");
  it.replies["agent-apps"] = { ...list(signedIn), serviceRefresh: { state: "refreshed" } };
  await it.pass(29_000);
  assert.equal(lists(it, before).length, 2, "and not again at once");
  await it.pass(1_000);
  assert.deepEqual([lists(it, before), apps.notice(), said(it, "claude")], [["read", "pick up", "pick up"], undefined, "Claude Code is ready. Cotal added its folder to PATH in ~/.zshrc."]);
  await it.pass(120_000);
  assert.equal(lists(it, before).length, 3);
});

test("the service finds a new app once the last agent stopped", async context => {
  const busy = working({ agents: [seats("acme", agent("writer"))] }), installed = { ...codex, state: "signed-in" as const };
  const it = await started(context, busy, it => { it.replies["agent-apps"] = list(codex); }), { apps } = it.app;
  it.replies["agent-apps"] = list(installed);
  it.replies["agent-app-install"] = { app: installed, serviceRefresh: { state: "pending", reason: "agents-running" } };
  await apps.install(codex);
  await it.pass(120_000);
  assert.deepEqual([lists(it).includes("pick up"), apps.notice()], [false, "Your spaces can use the new apps once the running agents finish."], "the agent would lose its service");
  const before = it.sent("agent-apps").length;
  it.replies["agent-apps"] = { ...list(installed), serviceRefresh: { state: "refreshed" } };
  await it.say(working());
  assert.deepEqual([lists(it, before), apps.notice(), said(it, "codex")], [["pick up"], undefined, "Codex is installed."]);
});

test("nothing is picked up by itself while another app is changed, or while nobody saw how a change ended", async context => {
  const it = await open(context, claude, codex, pi), { apps, operations } = it.app, installed = { ...codex, state: "signed-in" as const };
  it.replies["agent-apps"] = list(claude, installed, pi);
  it.replies["agent-app-install"] = body => body.name === "codex" ? { app: installed, serviceRefresh: { state: "pending", reason: "apps-changing" } } : undefined;
  void apps.install(pi);
  await settle();
  await apps.install(codex);
  await it.pass(120_000);
  assert.equal(lists(it).includes("pick up"), false);
  installing(it, "pi").answer(refused("OPERATION_UNKNOWN", { message: "No answer." }));
  await it.pass(120_000);
  assert.deepEqual([it.state("app:pi"), lists(it).includes("pick up")], ["failed", false]);
  const before = it.sent("agent-apps").length;
  await apps.check();
  await it.pass(120_000);
  assert.deepEqual([lists(it, before), it.state("app:pi")], [["read"], undefined], "the person's own check only looks as well, to its end, and settles it");
  it.replies["agent-apps"] = { ...list(claude, installed, pi), serviceRefresh: { state: "refreshed" } };
  await apps.check();
  assert.deepEqual([lists(it, before), apps.notice()], [["read", "pick up"], undefined], "the next one finds the apps");
  assert.ok(operations.running().length === 0);
});

test("a look for what nobody saw the end of never lets the service find new apps, however the look ends", async context => {
  const installed = { ...codex, state: "signed-in" as const }, it = await open(context, claude, installed), { apps, operations } = it.app, waits = { ...list(claude, installed), serviceRefresh: { state: "pending", reason: "apps-changing" } };
  it.replies["agent-apps"] = undefined;
  void apps.check();
  await settle();
  it.last("agent-apps").answer(waits);
  await settle();
  // The service may still find them by itself, and nobody sees how that ends either.
  it.last("agent-apps").answer(refused("OPERATION_UNKNOWN", { message: "No answer." }));
  await settle();
  void apps.check();
  await settle();
  it.last("agent-apps").answer(refused("OPERATION_UNKNOWN", { message: "No answer." }));
  await settle();
  assert.deepEqual([it.state("apps"), apps.notice()], ["failed", "Your spaces can use the new apps once Cotal is done with the other agent apps."]);
  const before = it.sent("agent-apps").length;
  it.replies["agent-apps"] = refused("OPERATION_FAILED", { message: "no" });
  await it.pass(120_000);
  operations.again("apps");
  await settle();
  await it.pass(120_000);
  assert.deepEqual([it.state("apps"), new Set(lists(it, before))], ["failed", new Set(["read"])], "a look that failed");
  it.replies["agent-apps"] = undefined;
  operations.again("apps");
  await settle();
  operations.end("apps");
  await settle();
  it.replies["agent-apps"] = list(claude, installed);
  await it.pass(120_000);
  assert.deepEqual([it.state("apps"), new Set(lists(it, before))], ["failed", new Set(["read"])], "one that was cancelled, and lists that were read by themselves since");
  operations.again("apps");
  await settle();
  assert.deepEqual([it.state("apps"), lists(it).at(-1)], [undefined, "read"], "one that came back only looked as well");
  it.replies["agent-apps"] = { ...list(claude, installed), serviceRefresh: { state: "refreshed" } };
  await apps.check();
  assert.deepEqual([lists(it).at(-1), apps.notice()], ["pick up", undefined], "the next one finds the apps");
});

test("new apps are not picked up while a repair runs or nobody saw how it ended, nor right after a list that couldn't be read", async context => {
  const installed = { ...codex, state: "signed-in" as const }, it = await open(context, claude, codex), { apps, fixes, operations } = it.app;
  it.replies["agent-apps"] = list(claude, installed);
  it.replies["repair-plan"] = undefined;
  void fixes.check();
  await settle();
  it.replies["agent-app-install"] = { app: installed, serviceRefresh: { state: "pending", reason: "apps-changing" } };
  await apps.install(codex);
  await it.pass(120_000);
  assert.deepEqual([it.state("fix"), lists(it).includes("pick up")], ["running", false]);
  it.last("repair-plan").answer(refused("OPERATION_UNKNOWN", { message: "No answer." }));
  await it.pass(120_000);
  assert.deepEqual([it.state("fix"), lists(it).includes("pick up")], ["failed", false]);
  operations.dismiss("fix");
  const before = it.sent("agent-apps").length;
  it.replies["agent-apps"] = refused("OPERATION_FAILED", { message: "no" });
  await apps.load().catch(() => undefined);
  await it.pass(30_000);
  assert.deepEqual(lists(it, before), ["read", "read"], "the list is read again first");
  it.replies["agent-apps"] = list(claude, installed);
  await it.pass(30_000);
  assert.deepEqual(lists(it, before), ["read", "read", "read", "pick up"]);
});

test("only the service's own next word changes what is said about finding the apps", async context => {
  const it = await open(context, claude, codex), { apps } = it.app, installed = { ...codex, state: "signed-in" as const }, now = list(claude, installed);
  it.replies["agent-apps"] = now;
  it.replies["agent-app-install"] = { app: installed, serviceRefresh: { state: "pending", reason: "unconfirmed" } };
  await apps.install(codex);
  const waits = "Cotal couldn't confirm that your spaces can use the new apps. Choose Check again.";
  assert.deepEqual([apps.notice(), said(it, "codex")], [waits, "Codex is installed. Cotal couldn't confirm that the background service can use it. Choose Check again."]);
  it.replies["agent-app-install"] = { app: { ...claude, state: "installed" } };
  it.replies["agent-apps"] = list({ ...claude, state: "installed" }, installed);
  await apps.install(claude);
  assert.equal(apps.notice(), waits, "another install that doesn't speak of it settles nothing");
  it.replies["agent-apps"] = { ...now, management: "local" };
  await apps.check();
  assert.deepEqual([apps.notice(), said(it, "codex")], [undefined, "Codex is installed."], "no service runs that could wait for anything");
  const before = it.sent("agent-apps").length;
  it.replies["agent-apps"] = now;
  await apps.load();
  assert.equal(apps.notice(), waits, "and it still holds when one runs again");
  await settle();
  assert.deepEqual(lists(it, before), ["read", "pick up"], "so that one is asked once by itself");
  await it.pass(120_000);
  assert.equal(it.sent("agent-apps").length, before + 2);
  it.replies["agent-apps"] = undefined;
  void apps.check();
  await settle();
  const asked = it.last("agent-apps");
  it.replies["agent-apps"] = refused("OPERATION_FAILED", { message: "no" });
  await apps.load().catch(() => undefined);
  asked.answer({ ...now, serviceRefresh: { state: "refreshed" } });
  await settle();
  assert.equal(apps.notice(), undefined, "a newer read that failed doesn't take the answer away");
});

test("what one service said before doesn't count once another copy runs it", async context => {
  const it = await open(context, claude), { apps } = it.app;
  it.replies["agent-apps"] = undefined;
  void apps.check();
  await settle();
  const older = it.last("agent-apps");
  it.replies["agent-apps"] = { management: "other-copy", serviceOwner: { kind: "app" }, apps: [claude] as unknown as Record<string, unknown>[] };
  await apps.load();
  older.answer({ ...list(claude), serviceRefresh: { state: "pending", reason: "apps-changing" } });
  await settle();
  const before = it.sent("agent-apps").length;
  it.replies["agent-apps"] = list(claude);
  await apps.load();
  await it.pass(120_000);
  assert.deepEqual([apps.notice(), lists(it, before)], [undefined, ["read"]]);
});

test("who runs the service is said for as long as it is true", async context => {
  const it = await open(context, claude), { apps } = it.app, out = { ...claude, state: "signed-out" as const }, other = { management: "other-copy", serviceOwner: { kind: "app" }, apps: [out] as unknown as Record<string, unknown>[] };
  it.replies["agent-app-install"] = { app: out, serviceRefresh: { state: "pending", reason: "unconfirmed" }, serviceOwner: { kind: "app" } };
  it.replies["agent-apps"] = other;
  await apps.install(claude);
  assert.deepEqual([it.sent("agent-app-sign-in"), it.state("app:claude")], [[], undefined], "the person first reads what that means, and signs in when they choose to");
  assert.match(said(it, "claude")!, /^Claude Code is installed\. Another copy of Cotal runs the background service/);
  it.replies["agent-apps"] = list(out);
  await apps.load();
  assert.deepEqual([apps.notice(), said(it, "claude")], [undefined, "Claude Code is installed."]);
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

test("an agent app's sign-in notice belongs to the Cotal sign-in that started it", async context => {
  const out = { ...claude, state: "signed-out" as const }, signedIn = { ...out, state: "signed-in" as const };
  const it = await open(context, out), { apps } = it.app;
  const person = (sub: string) => working({ account: account([], { sub }), managers: [], agents: [] });
  await it.say(person("ada"));
  it.replies["agent-app-sign-in"] = { app: signedIn };
  it.replies["agent-apps"] = list(signedIn);
  await apps.signIn(out);
  assert.equal(said(it, "claude"), "Claude Code is signed in.");
  await it.say(person("ada"));
  assert.equal(said(it, "claude"), "Claude Code is signed in.");
  await it.say(person("bea"));
  assert.equal(said(it, "claude"), undefined);
  await it.say(person("ada"));
  assert.equal(said(it, "claude"), undefined, "the former notice doesn't come back with the account");
});

test("an agent app's sign-in notice survives an account missing from one reading", async context => {
  const out = { ...claude, state: "signed-out" as const }, signedIn = { ...out, state: "signed-in" as const };
  const it = await open(context, out), { apps } = it.app;
  const machineId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const other = account([], { idpUrl: "https://example.test/api/auth", sub: "guest", machineId });
  const ada = account([], { sub: "ada", machineId });
  const guestSession = { idpUrl: other.idpUrl, sub: "guest", mode: "account" };
  const session = (sub: string) => ({ idpUrl: CLOUD, sub, mode: "account" });
  const say = async (accounts: Record<string, unknown>[], sessions?: Record<string, unknown>[]) => {
    await it.say(working({ account: { ...other, accounts, ...(sessions ? { sessions } : {}) }, managers: [], agents: [] }));
  };
  await say([other, { ...ada, machineId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" }]);
  it.replies["agent-app-sign-in"] = { app: signedIn };
  it.replies["agent-apps"] = list(signedIn);
  await apps.signIn(out);
  assert.equal(said(it, "claude"), "Claude Code is signed in.");
  await say([other], [guestSession, session("ada")]);
  assert.equal(said(it, "claude"), "Claude Code is signed in.");
  await say([other]);
  assert.equal(said(it, "claude"), "Claude Code is signed in.", "an older service may not list sessions");
  await say([other], [guestSession, session("ada")]);
  assert.equal(said(it, "claude"), "Claude Code is signed in.");
  await say([other], [guestSession, session("bea")]);
  assert.equal(said(it, "claude"), undefined, "the sessions can name a different person even when the computer list omits their provider");
});

test("an agent app's sign-in notice ends with another person at the same sign-in service, however its address is written", async context => {
  const out = { ...claude, state: "signed-out" as const }, signedIn = { ...out, state: "signed-in" as const }, other = "https://cloud.cotal.ai/api/auth", local = "http://127.0.0.2:4000/api/auth";
  for (const [name, before, after, stays] of [
    ["Cotal Cloud's other address, another person", [[CLOUD, "ada"]], [[other, "bea"]], false],
    ["Cotal Cloud's other address, the same person", [[CLOUD, "ada"]], [[other, "ada"]], true],
    ["one more person at the other address", [[CLOUD, "ada"]], [[CLOUD, "ada"], [other, "bea"]], true],
    ["a service on this computer, another person", [[local, "ada"]], [[local, "bea"]], false],
    ["a service on this computer, the same person", [[local, "ada"]], [[`${local}/`, "ada"]], true],
  ] as const) await context.test(name, async each => {
    const it = await open(each, out), { apps } = it.app;
    const say = (people: readonly (readonly [string, string])[]) => it.say(working({ account: account([], { idpUrl: people[0]![0], sub: people[0]![1], sessions: people.map(([idpUrl, sub]) => ({ idpUrl, sub, mode: "account" })) }), managers: [], agents: [] }));
    await say(before);
    it.replies["agent-app-sign-in"] = { app: signedIn };
    it.replies["agent-apps"] = list(signedIn);
    await apps.signIn(out);
    assert.equal(said(it, "claude"), "Claude Code is signed in.");
    await say(after);
    assert.equal(said(it, "claude"), stays ? "Claude Code is signed in." : undefined);
  });
});

test("a sign-in right after an install says that the app is ready where the service found it", async context => {
  for (const [serviceRefresh, text] of [[{ state: "refreshed" }, "Claude Code is ready."], [undefined, "Claude Code is signed in."], [{ state: "pending", reason: "unconfirmed" }, "Claude Code is signed in. Cotal couldn't confirm that the background service can use it. Choose Check again."]] as const) {
    context.mock.timers.reset();
    const it = await open(context, claude), out = { ...claude, state: "signed-out" as const }, signedIn = { ...claude, state: "signed-in" as const };
    it.replies["agent-app-install"] = { app: out, ...(serviceRefresh ? { serviceRefresh } : {}) };
    it.replies["agent-app-sign-in"] = () => { it.replies["agent-apps"] = list(signedIn); return { app: signedIn }; };
    await it.app.apps.install(claude);
    assert.equal(said(it, "claude"), text);
  }
});

test("the service's own later look makes a new app ready", async context => {
  const it = await open(context, claude), { apps } = it.app, out = { ...claude, state: "signed-out" as const }, signedIn = { ...claude, state: "signed-in" as const };
  it.replies["agent-app-install"] = { app: out, serviceRefresh: { state: "pending", reason: "unconfirmed" } };
  it.replies["agent-app-sign-in"] = () => { it.replies["agent-apps"] = list(signedIn); return { app: signedIn }; };
  await apps.install(claude);
  assert.match(said(it, "claude")!, /^Claude Code is signed in\. Cotal couldn't confirm/);
  it.replies["agent-apps"] = { ...list(signedIn), serviceRefresh: { state: "refreshed" } };
  await apps.check();
  assert.equal(said(it, "claude"), "Claude Code is ready.");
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
  await apps.load();
  assert.deepEqual([said(it, "claude"), it.state("app:codex")], [undefined, "failed"], "another connector took the name");
  it.replies["agent-apps"] = list(installed, { ...codex, package: "someone-codex" });
  await apps.load();
  assert.equal(it.state("app:codex"), undefined, "a failure is about the app it happened to");
});

test("a failure goes once the list no longer offers what failed", async context => {
  const out = { ...codex, state: "signed-out" as const }, needs = { ...pi, install: { source: "pi.example", needs: ["npm"] } }, no = refused("OPERATION_FAILED", { message: "no" });
  const cases: [string, AgentApp, (it: Stage, app: AgentApp) => Promise<void>, AgentApp, "failed" | undefined][] = [
    ["an install, and it is still missing", codex, (it, app) => it.app.apps.install(app), codex, "failed"],
    ["an install, and now its update waits to be verified", codex, (it, app) => it.app.apps.install(app), { ...codex, pendingCodexUpdate: "C:\\Codex" }, undefined],
    ["an install, and now it needs npm first", pi, (it, app) => it.app.apps.install(app), needs, undefined],
    ["an install, and now it is there", codex, (it, app) => it.app.apps.install(app), { ...codex, state: "signed-in" }, undefined],
    ["a sign-in, and it is still signed out", out, (it, app) => it.app.apps.signIn(app), out, "failed"],
    ["a sign-in, and nobody can tell", out, (it, app) => it.app.apps.signIn(app), { ...codex, state: "auth-unknown" }, "failed"],
    ["a sign-in, and now it is signed in", out, (it, app) => it.app.apps.signIn(app), { ...codex, state: "signed-in" }, undefined],
    ["a sign-in, and now it is gone", out, (it, app) => it.app.apps.signIn(app), codex, undefined],
  ];
  const it = await open(context, codex, pi);
  it.replies["agent-app-install"] = it.replies["agent-app-sign-in"] = no;
  for (const [what, before, press, after, state] of cases) {
    it.replies["agent-apps"] = list(before);
    await it.app.apps.load();
    await press(it, before);
    await settle();
    assert.equal(it.state(`app:${before.name}`), "failed", what);
    it.replies["agent-apps"] = list(after);
    await it.app.apps.load();
    assert.equal(it.state(`app:${before.name}`), state, what);
  }
  it.replies["agent-apps"] = list(codex);
  await it.app.apps.load();
  await it.app.apps.install(codex);
  assert.equal(it.state("app:codex"), "failed");
  await it.app.apps.check();
  assert.equal(it.state("app:codex"), undefined, "the person's own look starts afresh");
});

const own = (state: "ok" | "off", setup = true) => ({ title: "Your chats", ...(setup ? { setup: true as const } : {}), rows: [{ action: "connector" as const, label: "x", state, text: "" }] });

test("chats count as set up only when a list that was read afterwards says so", async context => {
  const before = { ...claude, state: "signed-in" as const, chats: own("off") }, after = { ...before, chats: own("ok") }, it = await open(context, before), { apps, operations } = it.app;
  it.replies["agent-app-setup"] = { app: after };
  await apps.setUpChats(before);
  assert.deepEqual([it.state("app:claude"), said(it, "claude")], ["failed", undefined], "the setup's own answer doesn't count");
  assert.match((operations.of("app:claude")!.error as Error).message, /still says that it isn't set up/);
  it.replies["agent-apps"] = refused("OPERATION_FAILED", { message: "no" });
  await apps.setUpChats(before);
  assert.deepEqual([it.state("app:claude"), (operations.of("app:claude")!.error as DaemonRefusal).code, said(it, "claude")], ["failed", "OPERATION_UNKNOWN", undefined], "without that list nobody can tell");
  it.replies["agent-apps"] = list(before);
  const sent = it.sent("agent-app-setup").length;
  operations.again("app:claude");
  await settle();
  assert.deepEqual([it.sent("agent-app-setup").length, it.state("app:claude")], [sent, undefined], "its button only looks");
  const { chats: _, ...silent } = after;
  it.replies["agent-apps"] = list(silent);
  await apps.setUpChats(before);
  assert.deepEqual([it.state("app:claude"), (operations.of("app:claude")!.error as DaemonRefusal).code, said(it, "claude")], ["failed", "OPERATION_UNKNOWN", undefined], "a list that says nothing about the chats doesn't either");
  operations.dismiss("app:claude");
  it.replies["agent-apps"] = list(before);
  await apps.load();
  it.replies["agent-apps"] = list(after);
  await apps.setUpChats(before);
  assert.equal(said(it, "claude"), "Claude Code is set up for your chats. Open a new chat to see whether it reaches acme.");
});

test("a setup that ran stays one, whatever else answers or is cancelled while its result is read", async context => {
  const before = { ...claude, state: "signed-in" as const, chats: own("off") }, after = { ...before, chats: own("ok") }, it = await open(context, before, codex), { apps, operations } = it.app;
  it.replies["agent-app-setup"] = {};
  it.replies["agent-app-install"] = it.replies["agent-apps"] = undefined;
  void apps.install(codex);
  void apps.setUpChats(before);
  await settle();
  const read = it.last("agent-apps");
  installing(it, "codex").answer({ app: { ...codex, state: "installed" } });
  await settle();
  read.answer(list(after, codex));
  await settle();
  assert.deepEqual([it.state("app:claude"), said(it, "claude"), states(it).codex], [undefined, "Claude Code is set up for your chats. Open a new chat to see whether it reaches acme.", "installed"], "another app's answer takes nothing from this one, and keeps its own");
  it.last("agent-apps").answer(list(before, { ...codex, state: "installed" }));
  await settle();
  void apps.setUpChats(before);
  await settle();
  operations.end("app:claude");
  await settle();
  assert.deepEqual([it.state("app:claude"), (operations.of("app:claude")?.error as DaemonRefusal | undefined)?.code], ["failed", "OPERATION_UNKNOWN"], "Cancel ends the look, and the setup ran all the same");
  const sent = it.sent("agent-app-setup").length;
  it.replies["agent-apps"] = list(after);
  operations.again("app:claude");
  await settle();
  assert.deepEqual([it.sent("agent-app-setup").length, it.state("app:claude")], [sent, undefined]);
});

test("a setup whose instructions help says them", async context => {
  const before = { ...claude, state: "signed-in" as const, chats: own("off") }, it = await open(context, before);
  it.replies["agent-app-setup"] = refused("OPERATION_FAILED", { message: "Claude Code is open", remedy: "Close Claude Code, then try again" });
  await it.app.apps.setUpChats(before);
  const { error, failure } = it.app.operations.of("app:claude")!;
  assert.equal(failureOf(error, failure).text, "Claude Code is open. Close Claude Code, then try again.");
});

test("a failure that asks for a fresh look only reads the list", async context => {
  const it = await open(context, codex), { apps, operations } = it.app;
  it.replies["agent-app-install"] = refused("OPERATION_FAILED", { message: "The older Codex moved. Choose Check again.", native: { code: "CODEX_REPLACE_FAILED", detail: { recovery: "check-again" } } });
  await apps.install(codex, true);
  assert.equal(it.state("app:codex"), "failed");
  operations.again("app:codex");
  await settle();
  assert.deepEqual([it.sent("agent-app-install").length, it.sent("agent-apps").at(-1), it.state("app:codex")], [1, { op: "agent-apps" }, undefined]);
});

test("an older Codex is replaced only after the person says so", async context => {
  const it = await open(context, codex), { apps } = it.app;
  it.replies["agent-app-install"] = body => body.replace ? { app: { ...codex, state: "signed-in" } } : refused("OPERATION_FAILED", { native: { code: "CODEX_REPLACE_REQUIRED", detail: { folder: "C:\\Codex" } } });
  await apps.install(codex);
  assert.equal(it.state("app:codex"), undefined, "a question is not a failure");
  assert.deepEqual([apps.get().replace, it.sent("agent-app-install")], [{ codex: "C:\\Codex" }, [{ op: "agent-app-install", name: "codex" }]], "it only asks");
  assert.deepEqual(appStatus(codex, "win32", apps.get().replace.codex).action, { kind: "replace", label: "Update Codex" });
  it.replies["agent-apps"] = list({ ...codex, state: "signed-in", version: "0.140.0", selectedByUpdate: true });
  await apps.install(codex, true);
  assert.deepEqual([said(it, "codex"), appStatus(row(it, "codex")!, "win32").text], ["Codex is updated.", "Signed in, version 0.140.0"], "the row says which one it is now");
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

test("another Codex that turns up doesn't take the way back to an update that was agreed to", async context => {
  const it = await open(context, codex), { apps } = it.app, another = { ...codex, state: "signed-in" as const };
  it.replies["agent-app-install"] = body => refused("OPERATION_FAILED", { native: { code: body.replace ? "CODEX_REPLACE_FAILED" : "CODEX_REPLACE_REQUIRED", detail: body.replace ? { recovery: "folder", output: "access denied" } : { folder: "C:\\Codex" } } });
  await apps.install(codex);
  it.replies["agent-apps"] = list(another);
  await apps.load();
  assert.equal(apps.status(row(it, "codex")!).action, undefined, "control: before the person agreed there is nothing left to ask");
  it.replies["agent-apps"] = list(codex);
  await apps.load();
  await apps.install(codex, true);
  it.replies["agent-apps"] = list(another);
  await apps.load();
  assert.deepEqual([it.state("app:codex"), apps.status(row(it, "codex")!).action], ["failed", { kind: "replace", label: "Update Codex" }]);
});

test("an updated Codex is not signed in without being asked, and one that nobody can find is no success", async context => {
  const it = await open(context, codex), { apps, operations } = it.app, out = { ...codex, state: "signed-out" as const, selectedByUpdate: true as const };
  it.replies["agent-app-install"] = { app: out };
  it.replies["agent-apps"] = list(out);
  await apps.install(codex, true);
  assert.deepEqual([it.sent("agent-app-sign-in"), said(it, "codex"), appStatus(row(it, "codex")!, "win32").action?.kind], [[], "Codex is updated.", "sign-in"]);
  it.replies["agent-apps"] = list({ ...codex, state: "signed-in", version: "0.120.0" });
  await apps.install(codex, true);
  assert.deepEqual([it.state("app:codex"), said(it, "codex")], [undefined, undefined], "the list shows another Codex now, so nothing is said of the one that was updated");
  for (const answer of [{}, { app: codex }]) {
    it.replies["agent-app-install"] = answer;
    it.replies["agent-apps"] = list(codex);
    await apps.install(codex, true);
    assert.equal(it.state("app:codex"), "failed");
    const { next, text } = failureOf(operations.of("app:codex")!.error, "x");
    assert.deepEqual([next, text], ["check", "Cotal couldn't verify the new Codex. Choose Check again."]);
  }
});

test("the question about an older Codex stays until something says that its folder is settled", async context => {
  const it = await open(context, codex), { apps, operations } = it.app, ask = async () => { await apps.install(codex); await settle(); return apps.get().replace.codex; };
  it.replies["agent-app-install"] = refused("OPERATION_FAILED", { native: { code: "CODEX_REPLACE_REQUIRED", detail: { folder: "C:\\Codex" } } });
  assert.equal(await ask(), "C:\\Codex");
  for (const look of [() => apps.load(), () => apps.check()]) {
    await look();
    assert.equal(apps.get().replace.codex, "C:\\Codex", "a list says nothing about the folder");
  }
  it.replies["agent-apps"] = list({ ...codex, state: "installed" });
  await apps.load();
  it.replies["agent-apps"] = list(codex);
  await apps.load();
  assert.equal(appStatus(row(it, "codex")!, "win32", apps.get().replace.codex).action?.kind, "replace", "another Codex came and went, and the folder is still there");
  it.replies["agent-apps"] = list({ ...codex, state: "installed", selectedByUpdate: true });
  await apps.load();
  assert.equal(apps.get().replace.codex, undefined, "Cotal uses the copy that took its place");
  it.replies["agent-apps"] = list(codex);
  await apps.load();
  assert.equal(await ask(), "C:\\Codex");
  it.replies["agent-apps"] = list({ ...codex, package: "someone-codex" });
  await apps.load();
  assert.equal(apps.get().replace.codex, undefined, "another connector took the name");
  it.replies["agent-apps"] = list(codex);
  await apps.load();
  assert.equal(await ask(), "C:\\Codex");
  await apps.openCodexFolder(codex);
  assert.deepEqual([it.state("app:codex"), apps.get().replace.codex], [undefined, "C:\\Codex"], "the row asks about the update again");
  it.commands.open_codex_recovery = () => { throw "The folder isn't there any more."; };
  await apps.openCodexFolder(codex);
  const { next, text } = failureOf(operations.of("app:codex")!.error, "x");
  assert.deepEqual([next, text], ["check", "The folder isn't there any more."]);
  const sent = it.sent("agent-app-install").length;
  operations.again("app:codex");
  await settle();
  assert.deepEqual([it.sent("agent-app-install").length, it.sent("agent-apps").at(-1), apps.get().replace.codex, it.state("app:codex")], [sent, { op: "agent-apps" }, undefined, undefined], "the folder is gone, so it looks, and the row offers Install");
});

test("Windows Settings open on the one page, change nothing here, and coming back reads the list again", async context => {
  const blocked = { ...codex, state: "signed-in" as const, obstacle: { reason: "Windows doesn't let this account make the link.", setting: "windows-developer-mode" as const } };
  const it = await open(context, blocked), { apps } = it.app;
  it.app.open("apps");
  await settle();
  const sent = it.asked.length;
  apps.openDeveloperSettings();
  await settle();
  assert.deepEqual([it.called("open_developer_settings"), it.asked.length, it.state("app:codex")], [[{}], sent, undefined], "it takes no argument, sends no request and holds up nothing");
  it.replies["agent-apps"] = list({ ...codex, state: "signed-in" });
  it.app.focused();
  await settle();
  assert.deepEqual([appStatus(row(it, "codex")!, "win32").tone, it.sent("agent-apps").at(-1)], ["ready", { op: "agent-apps" }]);
  it.commands.open_developer_settings = () => { throw "Windows Settings couldn't be opened."; };
  apps.openDeveloperSettings();
  await settle();
  assert.deepEqual(it.app.window.get().notices.map(({ text, problem }) => [text, problem]), [["Windows Settings couldn't be opened.", true]]);
});

test("coming back to the window reads the list again", async context => {
  const it = await open(context, claude), before = it.sent("agent-apps").length;
  it.app.focused();
  await settle();
  assert.equal(it.sent("agent-apps").length, before, "it was read a moment ago, and the page isn't open");
  it.app.open("apps");
  await settle();
  it.replies["agent-apps"] = list({ ...claude, state: "signed-in" });
  it.app.focused();
  await settle();
  assert.deepEqual([it.sent("agent-apps").length, states(it).claude], [before + 2, "signed-in"]);
  it.app.open("home");
  await it.pass(31_000);
  it.app.focused();
  await settle();
  assert.equal(it.sent("agent-apps").length, before + 3);
  it.replies["agent-app-install"] = undefined;
  void it.app.apps.install(claude);
  await settle();
  await it.pass(31_000);
  it.app.focused();
  await settle();
  assert.equal(it.sent("agent-apps").length, before + 3, "an app that is being changed reads it at its end");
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
  it.last("agent-apps").answer(list({ ...claude, state: "signed-in" }));
  await settle();
  // The same where the older list doesn't have the app at all.
  it.replies["agent-apps"] = undefined;
  void apps.load();
  const without = it.last("agent-apps");
  void apps.install(claude);
  await settle();
  without.answer(list(codex));
  await settle();
  assert.deepEqual(states(it), { claude: "signed-in", codex: "missing" });
  it.last("agent-apps").answer(list({ ...claude, state: "signed-in" }));
  await settle();
  it.replies["agent-apps"] = list(codex);
  await apps.load();
  assert.deepEqual(states(it), { codex: "missing" }, "control: a newer list takes it away");
});

test("a list that can't be read says so once, and keeps the one that was there", async context => {
  const it = await started(context, undefined, given => { given.replies["agent-apps"] = refused("OPERATION_FAILED", { message: "no" }); }), { apps } = it.app;
  assert.ok(apps.get().error);
  const before = it.sent("agent-apps").length;
  await it.pass(30_000);
  assert.deepEqual([it.sent("agent-apps").length, !!apps.get().error], [before + 1, true], "the first list is asked for again by itself");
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
