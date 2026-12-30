import assert from "node:assert/strict";
import { test } from "node:test";
import { failureOf } from "../src/failures.ts";
import { agentKey } from "../src/state/agents.ts";
import { ROW_COPY, sidebarWord, surfaceOf } from "../src/surface-copy.ts";
import { account, agent, CLOUD, connected, host, listed, nothingSetUp, programRemoved, refused, seats, serviceRemoved, settle, silent, stage, started, stoppedByYou, working, type Stage } from "./stage.ts";

test("Home hides a failed action only when a readable list has a running same-space successor", async context => {
  const it = await started(context, working({ agents: [seats("acme", agent("writer"))] }));
  const original = it.app.agents.inventory()!.agents[0]!;
  const successor = agent("writer", { lifecycleUid: "writer-new" });
  it.replies["agent-terminal"] = refused("OPERATION_FAILED", { message: "The terminal did not open." });
  await it.app.agents.terminal(original);
  assert.equal(it.state(agentKey(original)), "failed");
  for (const [label, rows, expected] of [
    ["readable with same-space successor", [seats("acme", successor)], ["writer-new"]],
    ["readable with explicitly ended predecessor", [seats("acme", agent("writer", { state: "exited" }), successor)], ["writer-new"]],
    ["readable without successor", [seats("acme")], ["uid-writer"]],
    ["same name in another space", [seats("acme"), seats("other", successor)], ["writer-new", "uid-writer"]],
    ["unreadable", [{ space: "acme", state: "unreadable" }], ["uid-writer"]],
  ] as const) {
    it.status = working({ agents: rows });
    await it.app.service.read();
    const { agents, kept } = it.app.agents.inventory()!;
    assert.deepEqual([...agents, ...kept].map(row => row.lifecycleUid), expected, label);
  }
});

const OWNER_MUST_ALLOW = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";
const row = (space: string, lastRefusal: string, observed = "not-requested") => connected(space, { observed, lastRefusal });
const UNREAD = "Cotal couldn't read C:\\Users\\ada\\.cotal\\auth\\accounts.json, so it can't check the accounts saved on this computer.";
const RECORD = "Cotal couldn't read this computer's record for this account, so changes from this account don't reach this computer.";
/** An account whose record on this computer can't be used, as the service has it: it isn't asked, so nothing is known of its spaces. */
const unrecorded = (reason: string, more = "", spaces: ReturnType<typeof connected>[] = []) => account(spaces, { hostSupport: "unknown", reason: `computer-record-${reason}`, message: `${RECORD}${more}` });
/** The agent host behind a row that says this of its space, as the service has them side by side. */
const hostFor = ({ space, observed }: ReturnType<typeof connected>) => observed === "connected" ? [host(String(space))] : observed === "starting" ? [host(String(space), { state: "starting" })]
  : observed === "offline" || observed === "unreachable" ? [host(String(space), { state: "starting", connection: { state: observed } })] : [];
const offline = (space: string) => connected(space, { observed: "offline" });
/** The word, the sentence and the button at the top of Home. */
const top = (it: Stage) => { const { word, title, action } = it.app.home.get().surface; return [word, title, action?.step, action?.label]; };

test("each state of this computer has one word, one sentence and at most one button", async context => {
  const spaces = (...rows: ReturnType<typeof connected>[]) => working({ account: account(rows), managers: rows.flatMap(hostFor) });
  const cases: [string, Parameters<typeof started>[1], (string | undefined)[]][] = [
    ["a space works", working(), ["Working", "This computer is connected", "dashboard", "Open dashboard"]],
    ["nothing set up", nothingSetUp(), ["Needs you", "Connect this computer", "sign-in", "Sign in"]],
    ["stopped by the person", stoppedByYou(), ["Needs you", "The background service is stopped", "start", "Start background service"]],
    ["no answer yet", silent(), ["Reconnecting", "The background service is restarting", undefined, undefined]],
    ["its package was removed", programRemoved(), ["Needs you", "The background service's program was removed", "take-over", "Use this app"]],
    ["setup runs", refused("SETUP_RUNNING"), ["Working", "Cotal is updating", undefined, undefined]],
    ["setup stopped partway", refused("SETUP_INTERRUPTED"), ["Needs you", "Setup was interrupted", "installer", "Download installer"]],
    ["another copy", refused("CONFLICT", { native: { code: "ANOTHER_INSTALLATION" } }), ["Needs you", "Another copy of Cotal runs the background service", "take-over", "Use this app"]],
    ["another program on its place", refused("CONFLICT", { native: { code: "SOCKET_IN_USE" } }), ["Needs you", "The background service can't start", "retry", "Try again"]],
    ["another user's service", refused("PEER_UID_MISMATCH"), ["Needs you", "The background service belongs to another user account", undefined, undefined]],
    ["the disk is full, says the refusal", refused("DISK_FULL"), ["Needs you", "Your disk is full", "retry", "Try again"]],
    ["the disk is full, says the service", working({ diskFull: true }), ["Needs you", "Your disk is full", undefined, undefined]],
    ["the sign-in ended", working({ account: account([connected("acme")], { mode: "sign-in-required" }) }), ["Needs you", "Sign in to keep this computer connected", "sign-in", "Sign in"]],
    ["the saved accounts can't be read", working({ account: { mode: "unavailable", hostSupport: "unknown", message: UNREAD, unread: UNREAD }, managers: [] }), ["Needs you", "Cotal can't read your saved accounts", undefined, undefined]],
    ["they can't be read, and the account from before asks for a sign-in", working({ account: account([connected("acme", { observed: "unreachable" })], { mode: "sign-in-required", unread: UNREAD }), managers: hostFor(connected("acme", { observed: "unreachable" })) }), ["Needs you", "Cotal can't read your saved accounts", undefined, undefined]],
    ["they can't be read, and the space from before works", working({ account: account([connected("acme")], { mode: "sign-in-required", unread: UNREAD }) }), ["Working", "This computer is connected", "dashboard", "Open dashboard"]],
    ["they can't be read, and a retry notice is from before", working({ account: account([connected("acme")], { unread: UNREAD, cloud: { state: "retrying", notice: "Can't reach Cotal Cloud. Cotal asks again by itself." } }) }), ["Working", "This computer is connected", "dashboard", "Open dashboard"]],
    ["this computer's record is damaged", working({ account: unrecorded("damaged", " Sign out and sign in again to list this computer anew."), managers: [] }), ["Needs you", "Cotal can't read this computer's record", "sign-out", "Sign out"]],
    ["a newer Cotal may have written the record", working({ account: unrecorded("newer", " A newer version of Cotal may have written it. Update Cotal."), managers: [] }), ["Needs you", "Cotal can't read this computer's record", undefined, undefined]],
    ["the record is damaged, and a space works", working({ account: unrecorded("damaged", "", [connected("acme")]) }), ["Working", "This computer is connected", "dashboard", "Open dashboard"]],
    ["something to put right", working({ recovery: { state: "needed" } }), ["Needs you", "The background service needs you", undefined, undefined]],
    ["no internet", spaces(offline("acme")), ["Reconnecting", "No internet connection", undefined, undefined]],
    ["the space can't be reached", spaces(connected("acme", { observed: "unreachable" })), ["Reconnecting", "Can't reach your space", "dashboard", "Open dashboard"]],
    ["a space still starts", spaces(connected("acme", { observed: "starting" })), ["Reconnecting", "Connecting your spaces", "dashboard", "Open dashboard"]],
    ["a space still starts, and its host has no page for the account", working({ account: account([], { hostSupport: "unsupported" }), managers: [host("acme", { state: "starting" })] }), ["Reconnecting", "Connecting your spaces", undefined, undefined]],
    ["no agent app", working({ account: account([connected("acme")]), managers: [host("acme", { connectors: [] })] }), ["Needs you", "Install an agent app", "apps", "Set up agent apps"]],
    ["no agent app, beside one that this system can't run", working({ account: account([connected("acme")]), managers: [host("acme", { connectors: [{ agent: "claude", state: "unavailable", reason: "claude harness needs claude on PATH - not found" }, { agent: "jcode", state: "unavailable", reason: "Cotal can't run jcode agents on Windows" }] })] }), ["Needs you", "Install an agent app", "apps", "Set up agent apps"]],
    ["the agent apps couldn't be made ready", working({ account: account([connected("acme")]), managers: [host("acme", { connectors: [{ agent: "claude", state: "unavailable", reason: "Claude wake channel setup failed: no channel" }, { agent: "pi", state: "unavailable", reason: "pi harness needs pi on PATH - not found" }] })] }), ["Needs you", "Cotal couldn't get an agent app ready", undefined, undefined]],
    ["an agent app is being set up", working({ account: account([connected("acme")]), managers: [host("acme", { connectors: [{ agent: "claude", state: "unavailable", reason: "Claude Code was found. Wake setup is running." }] })] }), ["Reconnecting", "Connecting your spaces", "dashboard", "Open dashboard"]],
    ["an older service without an agent app", spaces(row("acme", "no available application")), ["Needs you", "Install an agent app", "apps", "Set up agent apps"]],
    ["every space refused", spaces(row("acme", "not-signed-in"), row("lab", "The local space connection is held by https://old.example/api/auth.")), ["Needs you", "Can't connect to your spaces", undefined, undefined]],
    ["one space refused", spaces(connected("acme"), row("lab", "not-signed-in")), ["Needs you", "Can't connect to one of your spaces", undefined, undefined]],
    ["the only space asks for something while its agents run", { ...spaces(connected("acme")), serviceIdentityRepair: [{ space: "acme" }] }, ["Working", "This computer is connected", "dashboard", "Open dashboard"]],
    ["one asks while its agents run, another starts", { ...spaces(connected("acme"), connected("lab", { observed: "starting" })), serviceIdentityRepair: [{ space: "acme" }] }, ["Reconnecting", "One of your spaces isn't connected yet", "dashboard", "Open dashboard"]],
    ["one space can't be reached", spaces(connected("acme"), connected("lab", { observed: "unreachable" })), ["Reconnecting", "Can't reach one of your spaces", "dashboard", "Open dashboard"]],
    ["two spaces can't be reached", spaces(connected("acme"), connected("lab", { observed: "unreachable" }), connected("team", { observed: "unreachable" })), ["Reconnecting", "Can't reach 2 of your spaces", "dashboard", "Open dashboard"]],
    ["one space still starts", spaces(connected("acme"), connected("lab", { observed: "starting" })), ["Reconnecting", "One of your spaces isn't connected yet", "dashboard", "Open dashboard"]],
    ["signed out", working({ account: account([], { mode: "signed-out" }), managers: [] }), ["Needs you", "You signed out", "sign-in", "Sign in"]],
    ["signed in, no space yet", working({ account: account(), managers: [] }), ["Working", "This computer is connected to your account", "dashboard", "Open dashboard"]],
  ];
  for (const [name, status, expected] of cases) {
    await context.test(name, async each => { assert.deepEqual(top(await started(each, status)), expected); });
  }
});

test("Home carries the account host retry notice once status has it", async context => {
  const notice = "Can't reach Cotal Cloud. Running agents keep running. Cotal asks again by itself.";
  const cloud = { state: "retrying", notice };
  for (const [name, status] of [
    ["no space is on", working({ account: account([], { cloud }), managers: [] })],
    ["a space keeps working", working({ account: account([connected("acme")], { cloud }), managers: [host("acme")] })],
  ] as const) await context.test(name, async each => {
    const it = await started(each, status);
    const { word, cause, description } = it.app.home.get().surface;
    assert.deepEqual([word, cause, description], ["Reconnecting", "account-retrying", notice]);
  });
});

test("an account host notice appears when status first carries it", async context => {
  const notice = "Can't reach Cotal Cloud. Running agents keep running. Cotal asks again by itself.";
  const before = working({ account: account([connected("acme")]), managers: [host("acme")] });
  const retrying = working({ account: account([connected("acme")], { cloud: { state: "retrying", notice } }), managers: [host("acme")] });
  const it = await started(context, before);
  assert.equal(it.app.home.get().surface.word, "Working");
  await it.say(retrying);
  assert.equal(it.app.home.get().surface.cause, "account-retrying", "the daemon already held the notice back for its quiet minute");
});

test("the account host retry keeps the dashboard while a space works", async context => {
  const notice = "Can't reach Cotal Cloud. Running agents keep running. Cotal asks again by itself.";
  const retrying = working({ account: account([connected("acme")], { hostSupport: "unknown", cloud: { state: "retrying", notice } }), managers: [host("acme")] });
  const it = await started(context, retrying);
  assert.deepEqual(it.app.home.get().surface.action, { step: "dashboard", label: "Open dashboard" });
});

test("an account host retry in a collapsed session is carried", async context => {
  const notice = "Can't reach cotal.example.com. Cotal asks again by itself.";
  const first = account([], { machineId: "6f1f1f8c-3cf7-4ad5-9111-c74d3f59d39a" });
  const session = { idpUrl: "https://cotal.example.com/api/auth", mode: "account", cloud: { state: "retrying", notice } };
  const it = await started(context, working({ account: { ...first, accounts: [first], sessions: [{ idpUrl: first.idpUrl, mode: "account" }, session] }, managers: [] }));
  assert.deepEqual([it.app.home.get().surface.cause, it.app.home.get().surface.description], ["account-retrying", notice]);
  for (const malformed of [{}, [null]]) {
    it.status = working({ account: { ...first, accounts: [first], sessions: malformed }, managers: [] });
    await it.app.service.read();
    assert.equal(it.app.home.get().surface.cause, "account-only");
  }
});

test("a blank account host notice does not hide a usable one", async context => {
  const notice = "Can't reach cotal.example.com. Cotal asks again by itself.";
  const blank = account([], { cloud: { state: "retrying", notice: "   " } });
  const valid = account([], { idpUrl: "https://cotal.example.com/api/auth", cloud: { state: "retrying", notice } });
  const it = await started(context, working({ account: { ...blank, accounts: [blank] }, managers: [] }));
  assert.equal(it.app.home.get().surface.cause, "account-only");
  await it.say(working({ account: { ...blank, accounts: [blank, valid] }, managers: [] }));
  assert.deepEqual([it.app.home.get().surface.cause, it.app.home.get().surface.description], ["account-retrying", notice]);
});

test("the quiet minute before an account host notice keeps the surface", async context => {
  const it = await started(context, working({ account: account([], { cloud: { state: "retrying" } }), managers: [] }));
  assert.equal(it.app.home.get().surface.cause, "account-only");
});

test("a space's own retry stays ahead of the account host retry", async context => {
  const notice = "Can't reach Cotal Cloud. Cotal asks again by itself.";
  const it = await started(context, working({ account: account([connected("acme", { observed: "unreachable" })], { cloud: { state: "retrying", notice } }), managers: hostFor(connected("acme", { observed: "unreachable" })) }));
  const { cause, description } = it.app.home.get().surface;
  assert.equal(cause, "unreachable");
  assert.notEqual(description, notice);
});

test("Home names the file with the saved accounts that can't be read", async context => {
  const it = await started(context, working({ account: { mode: "unavailable", hostSupport: "unknown", message: UNREAD, unread: UNREAD }, managers: [] }));
  assert.equal(it.app.home.get().surface.description, UNREAD);
  await it.say(working());
  assert.deepEqual(top(it).slice(0, 2), ["Working", "This computer is connected"], "it is said for as long as it is true");
});

test("Home says what puts a damaged computer record right, and whose sign-in it is", async context => {
  const other = account([], { idpUrl: "https://cotal.example.com/api/auth" }), damaged = { ...unrecorded("damaged", " Sign out and sign in again to list this computer anew."), idpUrl: "http://127.0.0.1:4780/api/auth" };
  const it = await started(context, working({ account: { ...other, accounts: [other, damaged] }, managers: [] }));
  const { description, action } = it.app.home.get().surface;
  assert.deepEqual([description, action?.provider], [`${RECORD} Sign out and sign in again to list this computer anew.`, damaged.idpUrl]);
});

test("the headline calls the spaces connected only where all of them are", async context => {
  const missing = { connectors: [] }, broken = { connectors: [{ agent: "claude", state: "unavailable", reason: "Claude wake channel setup failed: no channel" }] };
  const both = (more: Record<string, unknown>, other: Record<string, unknown>) => working({ account: account([connected("acme"), connected("lab", other)]), managers: [host("acme", more), host("lab", { ...more, ...(other.observed ? { connection: { state: other.observed } } : {}) })] });
  const it = await started(context, both(missing, {})), said = () => { const { cause, description, openRow } = it.app.home.get().surface; return [cause, /spaces are connected/.test(description), openRow]; };
  assert.deepEqual(said(), ["no-app", true, undefined]);
  await it.say(both(missing, { observed: "unreachable" }));
  assert.deepEqual(said(), ["no-app", false, undefined]);
  await it.say(both(broken, {}));
  assert.deepEqual(said(), ["apps-failed", true, "acme"]);
  await it.say(both(broken, { observed: "unreachable" }));
  assert.deepEqual(said(), ["apps-failed", false, "acme"]);
  const { fix } = it.app.home.get().rows.find(item => item.space === "acme")!;
  assert.deepEqual([fix?.action, fix?.label], ["start", "Try again"], "the space's agent host sets its apps up when it starts");
});

test("Home mentions unreadable saved spaces alongside an account whose refresh failed", async context => {
  const it = await started(context, working(), given => {
    given.replies.spaces = { spaces: [listed("acme")], refresh: "failed", failedProviders: [CLOUD], unreadable: 1 };
  });
  assert.equal(it.app.spaces.get().notice, "Your spaces from Cotal Cloud couldn't be refreshed. The list may be out of date. Some of your spaces couldn't be read on this computer, so there may be more than these.");
});

/** An agent host whose one agent app couldn't be set up. Each start has a process of its own. */
const broken = (pid: number) => host("acme", { pid, connectors: [{ agent: "claude", state: "unavailable", reason: "Claude wake channel setup failed: no channel" }] });
test("Home explains the agent app retry while it runs and when the apps still aren't ready", async context => {
  const it = await started(context, working({ managers: [broken(1)] }));
  const { home, spaces, operations } = it.app;
  const row = () => home.get().rows.find(row => row.space === "acme")!;
  assert.equal(row().fix?.label, "Try again");
  it.replies["manager-start"] = undefined;
  const retry = spaces.fix(row());
  await settle();
  const during = [home.get().surface.title, operations.of("space:acme")?.label, home.get().surface.openRow];
  it.status = working({ managers: [broken(2)] });
  it.last("manager-start").answer(broken(2));
  await retry;
  assert.deepEqual([during, home.get().surface.title], [["Trying to get your agent apps ready", "Setting up agent apps…", "acme"], "Your agent apps still aren't ready"]);
  await it.say(working());
  assert.deepEqual([home.get().surface.title, it.state("space:acme")], ["This computer is connected", undefined]);
});

for (const [name, answer, title, text] of [
  ["it was refused", refused("OPERATION_FAILED", { message: "The agent host is ending." }), "Your agent apps still aren't ready", "The agent host is ending."],
  ["nobody saw how it ended", refused("OPERATION_UNKNOWN", { message: "Cotal stopped waiting." }), "This may not have finished", "Cotal stopped waiting."],
  ["a workflow put it off", { ...broken(1), reason: "The new Cotal version is waiting for workflow run r1 in space acme to finish." }, "Your agent apps still aren't ready", "A workflow is running in this space, so Cotal hasn't set up the agent apps again. Try again when the workflow has finished."],
] as const) test(`Home doesn't say that the agent apps were set up again where they weren't: ${name}`, async context => {
  const it = await started(context, working({ managers: [broken(1)] })), { home, spaces, operations } = it.app;
  it.replies["manager-start"] = answer;
  await spaces.fix(home.get().rows.find(row => row.space === "acme")!);
  const { state, error, failure } = operations.of("space:acme")!, shown = failureOf(error, failure);
  assert.deepEqual([state, shown.title, shown.text], ["failed", title, text]);
  const { cause, title: head, description } = home.get().surface;
  assert.deepEqual([cause, head, description], ["apps-failed", surfaceOf("apps-failed").title, surfaceOf("apps-failed").description]);
});

test("a computer that was used before is told that only its service is missing", async context => {
  const it = await started(context, serviceRemoved());
  assert.deepEqual(top(it), ["Needs you", "The background service isn't set up", "set-up", "Set up background service"]);
});

test("where nobody can tell whether a service is set up, only what is sure is said", async context => {
  const it = await started(context, refused("NOT_RUNNING", { message: "No service.", detail: { account: { idpUrl: CLOUD } } }));
  assert.deepEqual(top(it), ["Needs you", "The background service isn't running", "set-up", "Start background service"]);
  it.replies.service = { availability: "absent", identityKnown: true, agents: null, lines: null };
  await it.app.service.look();
  assert.deepEqual(top(it), ["Needs you", "The background service isn't set up", "set-up", "Set up background service"], "once it is known");
});

test("what only the space's owner can change stays on its row while another space works", async context => {
  const lab = host("lab", { state: "refused", hostingIntent: true, lastRefusal: OWNER_MUST_ALLOW });
  const it = await started(context, working({ account: account([connected("acme"), row("lab", OWNER_MUST_ALLOW, "refused")]), managers: [host("acme"), lab] }));
  assert.deepEqual(top(it).slice(0, 2), ["Working", "This computer is connected"]);
  assert.equal(it.app.home.get().rows.find(item => item.space === "lab")?.fix?.text, ROW_COPY.spaceOwnerMustAllow);
  await it.say(working({ account: account([row("lab", OWNER_MUST_ALLOW, "refused")]), managers: [lab] }));
  assert.equal(it.app.home.get().surface.word, "Needs you", "alone, it is what this computer waits for");
});

test("a short drop shows nothing, a long one shows after a minute, and Refresh shows it at once", async context => {
  const lost = connected("acme", { observed: "unreachable" }), down = working({ account: account([lost]), managers: hostFor(lost) });
  const it = await started(context);
  await it.say(down);
  assert.deepEqual([it.app.home.get().surface.word, it.app.home.get().rows[0]?.word], ["Working", "Working"]);
  await it.pass(30_000);
  await it.say(working());
  await it.say(down);
  await it.pass(59_000);
  assert.equal(it.app.home.get().surface.word, "Working", "the minute counts from the last drop");
  await it.pass(1_000);
  assert.deepEqual([it.app.home.get().surface.word, it.app.home.get().rows[0]?.word], ["Reconnecting", "Reconnecting"]);
  await it.say(working());
  assert.equal(it.app.home.get().surface.word, "Working", "good news never waits");
  await it.say(down);
  await it.app.spaces.refresh();
  await settle();
  assert.equal(it.app.home.get().surface.word, "Reconnecting");
});

test("a space that drops keeps its word for a minute, and offers nothing that needs the connection meanwhile", async context => {
  const it = await started(context, undefined, it => { it.replies.spaces = { spaces: [listed("acme")] }; }), acme = () => { const { word, works, instanceId, group } = it.app.home.get().rows[0]!; return [word, works, instanceId, group]; };
  assert.deepEqual(acme(), ["Working", true, "host-acme", "using"]);
  const lost = connected("acme", { observed: "unreachable" });
  await it.say(working({ account: account([lost]), managers: hostFor(lost) }));
  assert.deepEqual(acme(), ["Working", false, undefined, "using"]);
  await it.say(working({ account: account([connected("acme", { desired: false, removal: { state: "running" } })]) }));
  assert.deepEqual(acme(), ["Reconnecting", false, undefined, "review"], "a removal is no short drop, so it shows at once");
});

test("the status leads to the space that needs the person", async context => {
  const it = await started(context, working({ account: account([connected("acme"), row("lab", "not-signed-in")]), managers: [host("acme")] }));
  assert.deepEqual([it.app.home.get().surface.word, it.app.home.get().surface.openRow], ["Needs you", "lab"]);
  it.app.open("settings");
  it.app.showStatus();
  assert.deepEqual([it.app.window.get().page, it.app.window.get().show], ["home", { space: "lab", n: 1 }]);
  it.app.show("lab");
  assert.equal(it.app.window.get().show?.n, 2, "once more brings it into view once more");
  it.app.open("home");
  assert.equal(it.app.window.get().show, undefined);
});

test("while the service is silent no row claims that agents can run, and none offers a button that can't work", async context => {
  const it = await started(context);
  it.status = silent();
  await it.app.service.read();
  await it.pass(60_000);
  const [acme] = it.app.home.get().rows;
  assert.deepEqual([acme?.word, acme?.works, acme?.fix, acme?.instanceId], ["Reconnecting", false, undefined, undefined]);
});

test("a service that was just set up or started is starting, and a computer that was never connected doesn't reconnect", async context => {
  const coming = refused("NOT_RUNNING", { message: "No service.", detail: { installed: true } });
  const read = async (it: Stage, status: Stage["status"]) => { it.status = status; await it.app.service.read(); return top(it); };
  await context.test("set up for the first time", async each => {
    const it = await started(each, nothingSetUp());
    assert.deepEqual(await read(it, coming), ["Needs you", "Connect this computer", "sign-in", "Sign in"]);
    assert.deepEqual(await read(it, coming), ["Needs you", "Connect this computer", "sign-in", "Sign in"], "for as long as it starts");
    await it.pass(120_000);
    assert.deepEqual(top(it), ["Needs you", "The background service isn't running", "start", "Start background service"], "not for longer than a service may be silent");
  });
  await context.test("started again after a stop", async each => {
    const it = await started(each, stoppedByYou());
    const again = refused("NOT_RUNNING", { message: "No service.", detail: { installed: true, account: { idpUrl: CLOUD } } });
    assert.deepEqual(await read(it, again), ["Reconnecting", "The background service is starting", undefined, undefined]);
    assert.deepEqual((await read(it, working())).slice(0, 2), ["Working", "This computer is connected"]);
    assert.equal((await read(it, coming))[0], "Working", "a short gap later shows nothing");
    await it.pass(60_000);
    assert.equal(top(it)[1], "The background service is restarting", "and after a minute it is a restart again");
  });
});

test("while the service is stopped the spaces leave the one button to the top, and Start is seen there at once", async context => {
  const it = await started(context, working(), given => { given.replies.spaces = { spaces: [listed("acme"), listed("lab")] }; });
  const rows = () => it.app.home.get().rows.map(({ space, group, word, text, fix, unsaid }) => [space, group, word, text, fix?.label, unsaid]);
  const all = (text: string) => ["acme", "lab"].map(space => [space, "other", undefined, text, undefined, true]);
  it.status = stoppedByYou();
  await it.app.service.read();
  assert.deepEqual([top(it), rows()], [["Needs you", "The background service is stopped", "start", "Start background service"], all(ROW_COPY.serviceStopped)]);
  it.replies.start = undefined;
  void it.app.service.start();
  await settle();
  assert.deepEqual([top(it), rows()], [["Reconnecting", "The background service is starting", undefined, undefined], all(ROW_COPY.waitsForService)], "before the service has said anything");
  it.last("start").answer(refused("OPERATION_FAILED", { message: "no" }));
  await settle();
  assert.deepEqual([it.state("service"), top(it)[1], rows()], ["failed", "The background service is stopped", all(ROW_COPY.serviceStopped)], "a start that failed is over");
  it.replies.start = {};
  it.status = working();
  await it.app.service.start(true);
  assert.deepEqual([top(it)[1], rows()[0]!.slice(0, 3)], ["This computer is connected", ["acme", "using", "Working"]]);
  it.status = serviceRemoved();
  await it.app.service.read();
  assert.deepEqual([top(it)[1], rows()], ["The background service isn't set up", all(ROW_COPY.serviceNotSetUp)]);
  it.status = refused("NOT_RUNNING");
  await it.app.service.read();
  assert.deepEqual([top(it)[1], rows()], ["The background service isn't running", all(ROW_COPY.serviceStopped)], "nobody could tell whether one is set up");
});

test("Home says that a space connects from the moment the person turns the first one on, until it is over", async context => {
  const none = working({ account: account([]), managers: [], agents: [] }), says = (it: Stage) => top(it).slice(0, 2);
  const starts = working({ account: account([connected("acme", { observed: "starting" })]), managers: [host("acme", { state: "starting" })], agents: [] });
  const idle = ["Working", "No space is using this computer"], connecting = ["Reconnecting", "Connecting your spaces"];
  const open = (each: typeof context, status = none) => started(each, status, it => { it.replies.spaces = { spaces: [listed("acme"), listed("lab")] }; it.replies.setup = undefined; });
  const turnOn = async (it: Stage, space = "acme") => { void it.app.spaces.add(it.app.home.get().rows.find(row => row.space === space)!); await settle(); };
  await context.test("it connects", async each => {
    const it = await open(each);
    assert.deepEqual(says(it), idle);
    await turnOn(it);
    assert.deepEqual([it.state("space:acme"), says(it)], ["running", connecting], "before the service lists it");
    await it.say(starts);
    assert.deepEqual(says(it), connecting);
    await it.say(working());
    assert.deepEqual(says(it), ["Working", "This computer is connected"]);
  });
  await context.test("the person cancels it", async each => {
    const it = await open(each);
    await turnOn(it);
    it.app.operations.end("space:acme");
    assert.deepEqual([it.state("space:acme"), says(it)], ["stopping", idle]);
  });
  await context.test("it fails", async each => {
    const it = await open(each);
    await turnOn(it);
    it.last("setup").answer(refused("OPERATION_FAILED", { message: "no" }));
    await settle();
    assert.deepEqual([it.state("space:acme"), says(it)], ["failed", idle], "its row says what happened");
  });
  await context.test("somebody turns it on in the dashboard", async each => {
    const it = await open(each);
    await it.say(starts);
    assert.deepEqual(says(it), connecting);
  });
  await context.test("another space works meanwhile", async each => {
    const it = await open(each, working());
    await turnOn(it, "lab");
    assert.deepEqual([it.state("space:lab"), says(it)], ["running", ["Working", "This computer is connected"]]);
  });
  await context.test("an account retry does not hide the start", async each => {
    const cloud = { state: "retrying", notice: "Can't reach Cotal Cloud. Cotal asks again by itself." };
    const it = await open(each, working({ account: account([], { cloud }), managers: [], agents: [] }));
    await turnOn(it);
    assert.deepEqual([it.state("space:acme"), says(it)], ["running", connecting]);
  });
  await context.test("signing out still needs the person", async each => {
    const it = await open(each);
    await turnOn(it);
    await it.say(working({ account: account([], { mode: "signed-out" }), managers: [], agents: [] }));
    assert.deepEqual(says(it), ["Needs you", "You signed out"]);
    assert.equal(it.app.home.get().surface.action?.step, "sign-in");
  });
  await context.test("the service is gone for a moment while no space is on", async each => {
    const it = await open(each);
    it.status = silent();
    await it.app.service.read();
    assert.deepEqual([it.app.service.get().phase, says(it)], ["silent", idle], "a short gap shows nothing");
  });
});

test("Home says that the service stops from the moment the person stops it, and not that spaces connect", async context => {
  const stopping = ["Reconnecting", "The background service is stopping", undefined, undefined];
  const leaving = working({ account: account([connected("acme", { observed: "starting" })]), managers: [host("acme", { state: "stopping", hostingIntent: true })] });
  await context.test("it stops", async each => {
    const it = await started(each);
    it.replies.stop = undefined;
    void it.app.service.stop();
    await settle();
    assert.deepEqual(top(it), stopping);
    await it.say(leaving);
    assert.deepEqual(top(it), stopping, "while its spaces go");
    it.status = stoppedByYou();
    await it.app.service.read();
    assert.deepEqual([it.state("service"), top(it)[1]], ["running", "The background service is stopped"], "the stop's own answer comes later");
  });
  await context.test("it doesn't", async each => {
    const it = await started(each);
    it.replies.stop = undefined;
    void it.app.service.stop();
    await settle();
    it.last("stop").answer(refused("OPERATION_FAILED", { message: "no" }));
    await settle();
    assert.deepEqual([it.state("service"), top(it)[1]], ["failed", "This computer is connected"]);
  });
  await context.test("it is removed", async each => {
    const it = await started(each);
    it.replies["remove-service"] = undefined;
    void it.app.service.remove();
    await settle();
    assert.deepEqual(top(it), stopping);
  });
});

test("Start is seen on Home at once where a space or a sign-in is, also within the minute that a drop is held back", async context => {
  const starting = ["Reconnecting", "The background service is starting", undefined, undefined];
  await context.test("nobody ever signed in here", async each => {
    const it = await started(each, refused("NOT_RUNNING", { message: "Stopped.", detail: { installed: true, stopped: "by-you" } })), shown = () => [it.state("service"), top(it)[1]];
    it.replies.start = undefined;
    void it.app.service.start();
    await settle();
    assert.deepEqual(shown(), ["running", "The background service is stopped"], "the start's own row says that it starts");
    it.status = silent();
    it.last("start").answer({});
    await settle();
    assert.deepEqual(shown(), ["running", "Connect this computer"]);
  });
  await context.test("the service was removed, and the one that is set up again doesn't say whose sign-in is saved here", async each => {
    const it = await started(each, serviceRemoved());
    assert.deepEqual([top(it).slice(1), it.app.home.get().rows], [["The background service isn't set up", "set-up", "Set up background service"], []]);
    it.replies.install = undefined;
    void it.app.service.start();
    await settle();
    assert.deepEqual(top(it), starting);
    it.status = silent();
    it.last("install").answer({});
    await settle();
    assert.deepEqual([it.app.service.get().phase, it.state("service"), top(it)], ["silent", "running", starting]);
    await it.pass(15_000);
    assert.deepEqual([it.state("service"), top(it)], ["failed", starting], "the start ended without an answer, and nobody is asked to sign in again");
    await it.pass(105_000);
    assert.deepEqual(top(it), ["Needs you", "Can't reach the background service", "restart", "Restart background service"]);
  });
  await context.test("it was set up for the first time and has not run since", async each => {
    const it = await started(each, nothingSetUp());
    it.status = refused("NOT_RUNNING", { message: "No service.", detail: { installed: true } });
    await it.app.service.read();
    await it.pass(120_000);
    assert.deepEqual(top(it), ["Needs you", "The background service isn't running", "start", "Start background service"]);
    it.replies.start = undefined;
    void it.app.service.start();
    await settle();
    assert.deepEqual(top(it), starting);
  });
  await context.test("it ended by itself a moment ago", async each => {
    const it = await started(each), acme = () => { const { word, text } = it.app.home.get().rows[0]!; return [word, text]; };
    it.status = refused("NOT_RUNNING", { message: "No service.", detail: { installed: true, account: { idpUrl: CLOUD } } });
    await it.app.service.read();
    assert.deepEqual([top(it)[0], acme()[0]], ["Working", "Working"], "a short gap shows nothing");
    it.replies.start = undefined;
    void it.app.service.start();
    await settle();
    assert.deepEqual([top(it), acme()], [starting, ["Reconnecting", ROW_COPY.waitsForService]]);
  });
});

test("a computer that was never connected keeps its sign-in while its service starts", async context => {
  const it = await started(context, nothingSetUp()), shown = () => [it.app.service.get().phase, it.state("service"), top(it)];
  const signIn = ["Needs you", "Connect this computer", "sign-in", "Sign in"];
  it.replies.install = undefined;
  void it.app.service.start();
  await settle();
  assert.deepEqual(shown(), ["not-set-up", "running", signIn]);
  it.status = silent();
  it.last("install").answer({});
  await settle();
  assert.deepEqual(shown(), ["silent", "running", signIn], "it is set up, and has not answered yet");
  await it.pass(5_000);
  assert.deepEqual(shown(), ["silent", "running", signIn]);
  it.status = working({ account: undefined, managers: [], agents: [] });
  await it.pass(500);
  assert.deepEqual(shown(), ["ready", undefined, signIn], "and it goes on asking for the sign-in once the service runs");
});

test("a start that is asked for before the first answer says that this computer is being checked, until the service is known to be here", async context => {
  // Neither the watch nor a read of it says anything yet.
  const it = stage(context, silent());
  it.replies.status = it.replies["status-watch"] = undefined;
  void it.app.start();
  await settle();
  assert.equal(top(it)[1], "Checking this computer");
  it.replies.start = undefined;
  void it.app.service.start();
  await settle();
  assert.deepEqual([it.app.service.get().phase, it.state("service"), top(it)[1]], ["checking", "running", "Checking this computer"]);
  it.last("status").answer(stoppedByYou());
  await settle();
  assert.deepEqual([it.app.service.get().phase, it.state("service"), top(it)[1]], ["stopped", "running", "The background service is starting"]);
});

test("a service that isn't running is started, and one that runs and never answers is restarted after a question", async context => {
  const gone = refused("NOT_RUNNING", { message: "Stopped.", detail: { installed: true } });
  for (const [status, title, step] of [[gone, "The background service isn't running", "start"], [silent(), "Can't reach the background service", "restart"]] as const) {
    context.mock.timers.reset();
    const it = await started(context), looked = it.sent("repair-plan").length;
    it.status = status;
    await it.app.service.read();
    await it.pass(120_000);
    assert.deepEqual(top(it).slice(0, 3), ["Needs you", title, step]);
    assert.equal(it.sent("repair-plan").length - looked, step === "restart" ? 1 : 0, "the cause is looked for where a start alone may not do");
    assert.deepEqual([it.sent("start"), it.sent("stop")], [[], []], "and nothing changes by itself");
  }
});

test("the tray hears every change of the word once", async context => {
  const it = await started(context);
  await it.say(working({ agents: [] }));
  assert.deepEqual(it.called("set_connection_state"), [{ connected: true, label: "Working" }]);
  it.status = stoppedByYou();
  await it.app.service.read();
  await settle();
  assert.deepEqual(it.called("set_connection_state").at(-1), { connected: false, label: "Needs you" });
  assert.equal(it.called("set_connection_state").length, 2);
});

test("a word the tray did not take is sent again", async context => {
  let takes = false;
  const it = await started(context, working(), it => { it.commands.set_connection_state = () => { if (!takes) throw new Error("the tray is not there yet"); return null; }; });
  takes = true;
  const before = it.called("set_connection_state").length;
  await it.say(working());
  assert.equal(it.called("set_connection_state").length, before + 1);
});

test("the sign-in button belongs to the account that needs it", async context => {
  const other = "https://id.example/api/auth";
  const it = await started(context, working({ account: { idpUrl: CLOUD, mode: "account", accounts: [account([connected("acme")]), account([], { idpUrl: other, mode: "sign-in-required" })] } }));
  assert.equal(it.app.home.get().surface.action?.provider, other);
});

test("a space that stops with the service asks for nothing while the person restarts it", async context => {
  const running = working({ account: account([connected("acme")]), managers: [host("acme")] }), stopped = working({ account: account([connected("acme", { observed: "starting" })]), managers: [host("acme", { state: "stopped", hostingIntent: true })] });
  const it = await started(context, running), acme = () => { const { word, text, fix } = it.app.home.get().rows.find(({ space }) => space === "acme")!; return [word, text, fix?.label]; };
  it.replies.restart = undefined;
  void it.app.service.restart();
  await settle();
  await it.say(stopped);
  assert.deepEqual([acme(), top(it)[0]], [["Reconnecting", ROW_COPY.waitsForService, undefined], "Working"]);
  it.status = stopped;
  it.last("restart").answer({ state: "restarted" });
  await settle();
  assert.deepEqual([acme(), top(it).slice(0, 2)], [["Needs you", ROW_COPY.stopped, "Try again"], ["Needs you", "Can't connect to your spaces"]], "after the restart it stands for itself");
});

test("the sidebar says how the computer is where a plain word for it exists", async context => {
  const plain = { checking: "Checking", starting: "Connecting", "service-stopping": "Stopping", stopped: "Stopped", "not-set-up": "Not set up", "signed-out": "Signed out" } as const;
  for (const [cause, word] of Object.entries(plain)) assert.equal(sidebarWord(surfaceOf(cause as keyof typeof plain)), word);
  assert.deepEqual((["connected", "unreachable", "sign-in", "needs-fix"] as const).map(cause => sidebarWord(surfaceOf(cause))), ["Working", "Reconnecting", "Needs you", "Needs you"]);
  const it = await started(context, nothingSetUp());
  assert.equal(sidebarWord(it.app.home.get().surface), "Not signed in", "a computer that nobody has connected yet");
  assert.deepEqual(it.called("set_connection_state").at(-1), { connected: false, label: "Needs you" }, "the tray knows only its three words");
});
