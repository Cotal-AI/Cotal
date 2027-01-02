import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsHere } from "../src/space-rows.ts";
import { failureOf } from "../src/failures.ts";
import { account, CLOUD, connected, host, listed, nothingSetUp, refused, settle, started, stoppedByYou, turnedAway, working, type Stage } from "./stage.ts";

const KEY = `account:${CLOUD}`, SELF = "https://cloud.example.com/api/auth";
const prompt = (code: string) => ({ event: "login-prompt" as const, prompt: { verificationUriComplete: `https://cotal.cloud/device?user_code=${code}`, userCode: code, expiresAt: new Date(Date.now() + 600_000).toISOString() } });

test("signing in sets the service up, opens the browser, and reads the spaces", async context => {
  const it = await started(context, nothingSetUp()), { accounts, operations, approvals } = it.app;
  it.replies.install = () => { it.status = { state: "ready", version: "0.230.0", agents: [] }; return {}; };
  it.replies.login = undefined;
  const done = accounts.signIn(CLOUD);
  await settle();
  assert.deepEqual(it.asked.map(item => item.body.op).filter(op => op === "install" || op === "login"), ["install", "login"]);
  it.last("login").tell(prompt("ABCD"));
  await settle();
  assert.equal(operations.of(KEY)?.line, "Waiting for your approval in the browser.");
  assert.deepEqual([approvals.of(CLOUD)?.code, approvals.of(CLOUD)?.opened], ["ABCD", true]);
  it.status = working();
  it.last("login").answer({ outcome: "signed-in" });
  assert.equal(await done, true);
  assert.equal(approvals.of(CLOUD), undefined);
  assert.deepEqual(it.sent("spaces").at(-1), { op: "spaces", refresh: true });
  assert.equal(it.state(KEY), undefined);
});

test("a sign-in passes on what it changes for MCP servers from Cloud, and says nothing where nothing changes", async context => {
  const said = "More than one account is signed in on this computer account.";
  const it = await started(context, working({ account: undefined }));
  for (const [reply, shown] of [[{ outcome: "signed-in" }, undefined], [{ outcome: "signed-in", mcpNotice: said }, said]] as const) {
    it.replies.login = () => reply;
    assert.equal(await it.app.accounts.signIn(CLOUD), true);
    assert.equal(it.app.window.get().notices.at(-1)?.text, shown);
  }
});

test("what a sign-in said about several accounts goes once at most one is signed in", async context => {
  const more = "More than one account is signed in on this computer account.", replaced = "This sign-in replaced another account's.", third = "https://third.example.com/api/auth";
  const here = (...idps: string[]) => working({ account: { ...account([connected("acme")]), accounts: idps.map(idpUrl => account(idpUrl === CLOUD ? [connected("acme")] : [], { idpUrl })) } });
  const signedOut = (idp: string, ...left: string[]) => { const status = here(...left, idp), { accounts } = status.account as { accounts: Record<string, unknown>[] }; accounts.at(-1)!.mode = "signed-out"; return status; };
  const it = await started(context, here(CLOUD)), said = () => it.app.window.get().notices.map(({ text }) => text);
  const signIn = async (idp: string, mcpNotice: string, ...now: string[]) => { it.replies.login = () => { it.status = here(...now); return { outcome: "signed-in", mcpNotice }; }; assert.equal(await it.app.accounts.signIn(idp), true); };
  await signIn(SELF, more, CLOUD, SELF);
  it.app.tell("Something else.");
  await it.say(here(CLOUD, SELF));
  assert.deepEqual(said(), [more, "Something else."], "it stays while both are signed in");
  await signIn(third, more, CLOUD, SELF, third);
  await it.say(signedOut(third, CLOUD, SELF));
  assert.deepEqual(said(), ["Something else.", more], "and while two of three are left");
  await it.say(working({ account: { ...account(), unread: "Cotal can't read the accounts." } }));
  assert.deepEqual(said(), ["Something else.", more], "and while nobody can say who is signed in");
  await it.say(signedOut(SELF, CLOUD));
  assert.deepEqual(said(), ["Something else."]);
  // The other account is one that this window doesn't see, so the message comes with one sign-in here and stays with it.
  await signIn(CLOUD, replaced, CLOUD);
  await it.say(here(CLOUD));
  assert.deepEqual(said(), ["Something else.", replaced]);
  await it.say(signedOut(CLOUD));
  assert.deepEqual(said(), ["Something else."]);
});

test("a sign-in can be cancelled while it waits for the browser", async context => {
  const it = await started(context, working({ account: undefined })), { accounts, operations, approvals } = it.app;
  it.replies.login = undefined;
  void accounts.signIn(CLOUD);
  await settle();
  it.last("login").tell(prompt("ABCD"));
  await settle();
  operations.end(KEY);
  await settle();
  assert.equal(it.last("login").stopped, true);
  assert.deepEqual([it.state(KEY), approvals.of(CLOUD)], [undefined, undefined]);
});

const BUSY = turnedAway("LOGIN_IN_PROGRESS", "a sign-in is already in progress on this daemon; cancel it or wait for its result");

test("a second sign-in waits for its turn on its own row, and goes ahead by itself once the first is over", async context => {
  const it = await started(context, working({ account: undefined })), { accounts, operations, approvals } = it.app, other = `account:${SELF}`;
  // The background service takes one at a time and turns the second away.
  it.replies.login = () => it.asked.filter(item => item.body.op === "login" && !item.answered).length > 1 ? BUSY : undefined;
  void accounts.signIn(CLOUD);
  await settle();
  it.last("login").tell(prompt("ABCD"));
  void accounts.signIn(SELF);
  await settle();
  assert.deepEqual([it.sent("login").map(item => item.idp), operations.of(other)?.line, it.state(other)], [[CLOUD, SELF], "Waiting for another sign-in to finish.", "running"]);
  await it.pass(5_000);
  assert.deepEqual([it.sent("login").length, it.state(other)], [3, "running"], "it asks again after a while, in case the other one runs elsewhere");
  operations.end(KEY);
  await settle();
  assert.deepEqual([it.state(KEY), it.sent("login").length, operations.of(other)?.line], [undefined, 4, "Opening your browser…"], "without waiting for the clock");
  it.last("login").tell({ event: "login-prompt", prompt: { verificationUriComplete: "https://cloud.example.com/device?user_code=WXYZ", userCode: "WXYZ" } });
  await settle();
  assert.equal(approvals.of(SELF)?.code, "WXYZ");
  operations.end(other);
  await settle();
  assert.deepEqual([it.state(other), approvals.of(SELF)], [undefined, undefined], "and waiting or not, it can be cancelled");
});

test("adding a space waits for a sign-in that runs, and leaves its approval page alone", async context => {
  const it = await started(context, undefined, given => { given.replies.spaces = { spaces: [listed("acme"), listed("launch", "Launch week")] }; }), { accounts, spaces, approvals } = it.app;
  it.replies.login = undefined;
  void accounts.signIn(CLOUD);
  await settle();
  it.last("login").tell(prompt("ABCD"));
  await settle();
  it.replies.setup = refused("CONFLICT", { message: "busy", native: { code: "LOGIN_IN_PROGRESS" } });
  void spaces.add(it.app.home.get().rows.find(row => row.space === "launch")!);
  await settle();
  assert.deepEqual([it.app.operations.of("space:launch")?.line, approvals.of(CLOUD)?.code], ["Waiting for another sign-in to finish.", "ABCD"]);
  it.replies.setup = undefined;
  await it.pass(5_000);
  assert.deepEqual([it.sent("setup").length, approvals.of(CLOUD)?.code], [2, "ABCD"]);
  it.app.operations.end("space:launch");
  await settle();
  assert.equal(approvals.of(CLOUD)?.code, "ABCD", "a setup that opened no page closes none");
});

test("a sign-in nobody saw the end of is looked at and not started again", async context => {
  const it = await started(context, working({ account: undefined })), { accounts, operations } = it.app;
  it.replies.login = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await accounts.signIn(CLOUD);
  assert.equal(it.state(KEY), "failed");
  operations.again(KEY);
  await settle();
  assert.deepEqual([it.state(KEY), it.sent("login").length], [undefined, 1]);
  it.replies.login = refused("OPERATION_UNKNOWN", { message: "No answer." });
  await accounts.signIn(CLOUD);
  it.replies.spaces = undefined;
  operations.again(KEY);
  await settle();
  operations.end(KEY);
  await settle();
  assert.deepEqual([it.last("spaces").body, it.last("spaces").stopped, it.state(KEY), it.sent("login").length], [{ op: "spaces", refresh: false }, true, undefined, 2], "Cancel ends its look at the spaces too");
});

test("a browser that does not open is said, and its page stays to open again", async context => {
  const it = await started(context, working({ account: undefined }), given => { given.commands.open_browser = () => new Error("no browser"); });
  it.replies.login = undefined;
  void it.app.accounts.signIn(CLOUD);
  await settle();
  it.last("login").tell(prompt("ABCD"));
  await settle();
  assert.equal(it.app.approvals.of(CLOUD)?.opened, false);
  it.commands.open_browser = () => null;
  await it.app.approvals.open(CLOUD);
  assert.equal(it.app.approvals.of(CLOUD)?.opened, true);
});

test("each way a sign-in ends without one says what to do", async context => {
  const it = await started(context, working({ account: undefined })), { accounts, operations } = it.app;
  for (const [reason, title] of [["denied", "Sign-in was declined"], ["expired", "Your code has expired"], ["unreachable", "The sign-in service isn't answering"], ["authorization-refused", "The sign-in service refused the request"]] as const) {
    it.replies.login = { outcome: "refused", reason, message: "No." };
    await accounts.signIn(CLOUD);
    const operation = operations.of(KEY)!;
    assert.equal(operation.state, "failed", reason);
    assert.equal(failureOf(operation.error, operation.failure).title, title);
  }
});

test("at a typed address, no answer and another page's answer point to the address", async context => {
  const it = await started(context, working({ account: undefined })), { accounts, operations } = it.app;
  const said = async (provider: string, result: Record<string, unknown>) => {
    it.replies.login = { outcome: "failed", message: "No.", ...result };
    await accounts.signIn(provider);
    const operation = operations.of(`account:${provider}`)!;
    return failureOf(operation.error, operation.failure).title;
  };
  for (const reason of ["authorization-refused", "refused"]) assert.equal(await said(SELF, { reason, notCotal: true }), "This address didn't answer as Cotal", reason);
  assert.equal(await said(SELF, { reason: "unreachable" }), "This address isn't answering");
  assert.equal(await said(SELF, { reason: "authorization-refused" }), "The sign-in service refused the request", "a Cotal server's own refusal keeps its words");
  assert.equal(await said(CLOUD, { reason: "unreachable", notCotal: true }), "The sign-in service isn't answering", "nobody typed Cotal Cloud's address");
});

// Signing out -----------------------------------------------------------------------------------------------------------------------

const review = (...names: string[]) => ({ kind: "logout-review", idp: CLOUD, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: [{ space: "acme", agents: names.map(name => ({ id: `id-${name}`, name, application: "codex" })) }] });

test("signing out says which agents stop, and sends the list that was shown", async context => {
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = review("writer");
  await accounts.askSignOut(CLOUD);
  assert.match(accounts.get().questions[CLOUD]!.text, /^Signing out stops 1 running agent \(writer \(Codex\)\)/);
  assert.deepEqual(it.sent("logout"), [], "nothing changed yet");
  it.replies.logout = () => { it.status = working({ account: account([], { mode: "signed-out" }) }); return { localLoginCleared: true }; };
  await accounts.confirm(CLOUD);
  assert.deepEqual(it.sent("logout"), [{ op: "logout", idp: CLOUD, stopAgents: true, reviewed: { idp: CLOUD, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: [{ space: "acme", agents: ["id-writer"] }] } }]);
  assert.deepEqual([accounts.get().questions, accounts.get().outcomes, it.state(KEY)], [{}, {}, undefined]);
});

test("where the account's server doesn't confirm, the person is signed out here and told so", async context => {
  const it = await started(context, undefined, given => { given.replies.spaces = { spaces: [listed("acme", "Acme Inc.")] }; }), { accounts } = it.app;
  it.replies["logout-review"] = review("writer");
  await accounts.askSignOut(CLOUD);
  it.replies.logout = () => { it.status = working({ account: account([], { mode: "signed-out" }) }); return { localLoginCleared: true, serverRevoked: false, disconnectedSpaces: ["acme"], unconfirmedSpaces: ["acme"] }; };
  await accounts.confirm(CLOUD);
  assert.deepEqual([accounts.get().questions, accounts.get().outcomes, it.state(KEY)], [{}, {}, undefined]);
  assert.equal(it.app.window.get().notices.at(-1)?.text, "You're signed out on this computer. Cotal Cloud didn't confirm it, so this sign-in may stay valid there until it expires. The space Acme Inc. didn't confirm it either, so it may still list this computer.");
});

test("signing out while the background service is stopped takes the account's spaces off Home, and no other account's", async context => {
  const both = [account([], { hostSupport: "unsupported" }), account([], { idpUrl: SELF, hostSupport: "unsupported" })];
  const it = await started(context, working({ account: { ...both[0], accounts: both }, managers: [] }), given => { given.replies.spaces = { spaces: [listed("acme", "Acme Inc."), listed("team", "Team", SELF)] }; }), { accounts, service, home } = it.app;
  const shown = () => home.get().rows.map(({ label }) => label);
  it.status = stoppedByYou();
  await service.read();
  assert.deepEqual([service.get().phase, shown()], ["stopped", ["Acme Inc.", "Team"]]);
  it.replies["logout-review"] = { ...review(), spaces: [] };
  for (const [kept, now] of [[true, ["Acme Inc.", "Team"]], [false, ["Team"]]] as const) {
    it.replies.logout = { localLoginCleared: !kept };
    await accounts.askSignOut(CLOUD);
    await accounts.confirm(CLOUD);
    assert.deepEqual([service.get().phase, shown()], ["stopped", now], kept ? "a newer sign-in that was kept keeps its spaces" : "signed out");
  }
});

test("a question belongs to its account however the service writes the address", async context => {
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = review("writer");
  await accounts.askSignOut(`${CLOUD}/`);
  assert.deepEqual(Object.keys(accounts.get().questions), [CLOUD]);
  it.replies.logout = { localLoginCleared: false };
  await accounts.confirm(`${CLOUD}/`);
  assert.deepEqual([it.sent("logout").length, accounts.get().questions, Object.keys(accounts.get().outcomes)], [1, {}, [CLOUD]]);
  accounts.clear(`${CLOUD}/`);
  assert.deepEqual(accounts.get().outcomes, {});
});

test("keeping the account asks for nothing, and Cancel ends the check", async context => {
  const it = await started(context), { accounts, operations } = it.app;
  it.replies["logout-review"] = review();
  await accounts.askSignOut(CLOUD);
  accounts.clear(CLOUD);
  await accounts.confirm(CLOUD);
  assert.deepEqual(it.sent("logout"), []);
  it.replies["logout-review"] = undefined;
  void accounts.askSignOut(CLOUD);
  await settle();
  operations.end(KEY);
  await settle();
  assert.equal(it.last("logout-review").stopped, true);
  assert.deepEqual([accounts.get().questions, accounts.get().outcomes, it.state(KEY)], [{}, {}, undefined]);
  void accounts.askSignOut(CLOUD);
  await settle();
  it.last("logout-review").answer(review());
  operations.end(KEY);
  await settle();
  assert.deepEqual([accounts.get().questions, accounts.get().outcomes, it.state(KEY)], [{}, {}, undefined], "also when the answer is there already");
});

test("when other agents run by then, signing out asks again and stops nothing", async context => {
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = review();
  await accounts.askSignOut(CLOUD);
  it.replies.logout = refused("REVIEW_REQUIRED", { review: review("writer") });
  await accounts.confirm(CLOUD);
  const question = accounts.get().questions[CLOUD]!;
  assert.equal(question.kind === "sign-out" && question.lead, "Review which agents will stop before you sign out. Nothing was stopped or signed out.");
  assert.match(question.text, /stops 1 running agent/);
});

test("a newer sign-in that was kept is said, and never shown as signed out", async context => {
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = review();
  it.replies.logout = { localLoginCleared: false };
  await accounts.askSignOut(CLOUD);
  await accounts.confirm(CLOUD);
  assert.equal(accounts.get().outcomes[CLOUD]?.text, "You're still signed in. Cotal kept the newer sign-in.");
});

test("a sign-out that did not finish offers its own next step", async context => {
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = review();
  it.replies.logout = refused("OPERATION_FAILED", { message: "no", detail: { failedSpace: "acme" } });
  await accounts.askSignOut(CLOUD);
  await accounts.confirm(CLOUD);
  assert.deepEqual(accounts.get().outcomes[CLOUD]?.action, { kind: "retry", label: "Try again" });
  accounts.next(CLOUD);
  await settle();
  assert.equal(accounts.get().questions[CLOUD]?.kind, "sign-out", "it asks again with what is true now");
  it.replies["logout-review"] = refused("UNKNOWN_OP");
  await accounts.askSignOut(CLOUD);
  assert.deepEqual(accounts.get().outcomes[CLOUD]?.action, { kind: "restart-service", label: "Restart background service" });
  it.replies.restart = undefined;
  accounts.next(CLOUD);
  await settle();
  assert.deepEqual([it.app.window.get().ask, it.sent("restart")], ["restart", []], "a restart is asked about first");
  it.app.ask();
  assert.ok(accounts.get().outcomes[CLOUD], "Cancel keeps the way on");
  accounts.next(CLOUD);
  it.app.answer();
  await settle();
  assert.deepEqual([accounts.get().outcomes[CLOUD], it.sent("restart").length], [undefined, 1]);
});

// Every space of one account ----------------------------------------------------------------------------------------------------------

const OFF = { observed: "removed on this computer", desired: false }, CUSTODY = "c".repeat(64);
const two = (acme = {}, launch = {}, managers = [host("acme"), host("launch")]) => working({ account: account([connected("acme", acme), connected("launch", launch)]), managers });
const agentsOf = (space: string, ...names: string[]) => ({ kind: "service-disconnect-review", space, custody: CUSTODY, agents: names.map(name => ({ id: `id-${name}`, name, application: "codex" })) });
/** Two spaces of one account, each with an agent, and a computer that shows what was taken off it. */
const withTwo = async (context: Parameters<typeof started>[0]) => {
  const it = await started(context, two(), it => { it.replies.spaces = { spaces: [listed("acme", "Acme Research"), listed("launch", "Launch week")] }; });
  it.replies["service-disconnect-review"] = request => request.space === "acme" ? agentsOf("acme", "writer") : agentsOf("launch");
  it.replies["service-disconnect"] = request => { it.status = request.space === "acme" ? two(OFF, {}, [host("launch")]) : two(OFF, OFF, []); return { state: "disconnected" }; };
  return it;
};
const asked = (it: Stage) => { const question = it.app.accounts.get().questions[CLOUD]; return question?.kind === "spaces" ? [question.lead, ...question.items] : question?.kind; };

test("every space of an account goes after one question, and the sign-in stays", async context => {
  const it = await withTwo(context), { accounts } = it.app;
  await accounts.askSpaces(CLOUD);
  assert.deepEqual(asked(it), ["Turn off your spaces at Cotal Cloud on this computer?", "Acme Research: This stops 1 running agent: writer (Codex).", "Launch week: No agents are running from this space."]);
  assert.deepEqual(it.sent("service-disconnect"), [], "nothing changed yet");
  await accounts.confirm(CLOUD);
  assert.deepEqual(it.sent("service-disconnect"), [
    { op: "service-disconnect", space: "acme", provider: CLOUD, reviewed: { agents: ["id-writer"], custody: CUSTODY } },
    { op: "service-disconnect", space: "launch", provider: CLOUD, reviewed: { agents: [], custody: CUSTODY } },
  ], "one after the other, each only while it is this account's");
  assert.deepEqual([it.sent("logout"), accounts.get().questions, accounts.get().outcomes, it.state(KEY)], [[], {}, {}, undefined]);
  assert.equal(it.app.window.get().notices.at(-1)?.text, "Acme Research and Launch week are off on this computer. You're still signed in to Cotal Cloud.");
});

test("a cancelled look at an account's spaces asks nothing, also when its last answer is there already", async context => {
  const it = await withTwo(context), { accounts, operations } = it.app;
  it.replies["service-disconnect-review"] = request => request.space === "acme" ? agentsOf("acme", "writer") : undefined;
  void accounts.askSpaces(CLOUD);
  await settle();
  it.last("service-disconnect-review").answer(agentsOf("launch"));
  operations.end(KEY);
  await settle();
  assert.deepEqual([asked(it), it.state(KEY), it.sent("service-disconnect-review").length], [undefined, undefined, 2]);
});

test("agents that started meanwhile are asked about before anything else goes", async context => {
  const it = await withTwo(context), { accounts } = it.app, removes = it.replies["service-disconnect"] as (request: { op: string }) => Record<string, unknown>;
  await accounts.askSpaces(CLOUD);
  it.replies["service-disconnect"] = request => request.space === "acme" ? removes(request) : refused("REVIEW_REQUIRED", { message: "The agents changed.", review: agentsOf("launch", "reader") });
  await accounts.confirm(CLOUD);
  assert.deepEqual(asked(it), ["Acme Research is off on this computer. The running agents changed. Check the list again.", "Launch week: This stops 1 running agent: reader (Codex)."]);
  it.replies["service-disconnect"] = removes;
  await accounts.confirm(CLOUD);
  assert.deepEqual(it.sent("service-disconnect").at(-1)?.reviewed, { agents: ["id-reader"], custody: CUSTODY });
  assert.deepEqual([asked(it), it.sent("service-disconnect").length], [undefined, 3]);
});

test("a space that went to another account, or whose end nobody saw, stops it there and says how far it came", async context => {
  for (const [name, answer, text] of [
    ["another account's", refused("CONFLICT", { native: { code: "DISCONNECT_ACCOUNT_CHANGED" } }), /^One of these spaces belongs to another account by now, so Cotal stopped there\. Launch week is still on\.$/],
    ["nobody saw the end", refused("OPERATION_UNKNOWN", { message: "No answer." }), /^Cotal couldn't confirm that Acme Research is off on this computer\. Launch week is still on\.$/],
    ["the new list can't be read", refused("REVIEW_REQUIRED", { message: "The agents changed." }), /^Acme Research wasn't turned off\. .+ Launch week is still on\.$/],
  ] as const) await context.test(name, async each => {
    const it = await withTwo(each), { accounts } = it.app;
    await accounts.askSpaces(CLOUD);
    it.replies["service-disconnect"] = answer;
    it.replies["service-disconnect-review"] = refused("UNREACHABLE");
    await accounts.confirm(CLOUD);
    const outcome = accounts.get().outcomes[CLOUD]!;
    assert.match(outcome.text, text);
    assert.deepEqual([outcome.problem, outcome.action, it.sent("service-disconnect").length], [true, { kind: "spaces", label: "Check again" }, 1], "the second space was left alone");
    const reviews = it.sent("service-disconnect-review").length;
    accounts.next(CLOUD);
    await settle();
    assert.deepEqual([it.sent("service-disconnect").length, it.sent("service-disconnect-review").length > reviews], [1, true], "the button only reads what is still there");
  });
});

test("an account without a space here says so and asks nothing", async context => {
  const it = await started(context, two(OFF, OFF, []));
  await it.app.accounts.askSpaces(CLOUD);
  assert.deepEqual([asked(it), it.app.window.get().notices.at(-1)?.text], [undefined, "None of your spaces at Cotal Cloud is on for this computer."]);
});

test("files this account can't open are named before access to them changes", async context => {
  const target = { path: "account.json", kind: "file", from: "0000", to: "0600" };
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = refused("REVIEW_REQUIRED", { detail: { file: "session", fix: "permissions" }, repair: { targets: [target] } });
  await accounts.askSignOut(CLOUD);
  const question = accounts.get().questions[CLOUD]!;
  assert.deepEqual(question.kind === "access" && question.items, ["account.json: your account can read and change it again"]);
  it.replies["logout-repair"] = { kind: "logout-repair", targets: [{ ...target, outcome: "changed" }] };
  it.replies["logout-review"] = review("writer");
  await accounts.confirm(CLOUD);
  assert.deepEqual([it.sent("logout-repair"), it.sent("logout-review"), it.sent("logout")], [[{ op: "logout-repair", idp: CLOUD, targets: [target] }], [{ op: "logout-review", idp: CLOUD }, { op: "logout-review", idp: CLOUD }], []]);
  const next = accounts.get().questions[CLOUD]!;
  assert.deepEqual([next.kind, next.lead, "file" in next, accounts.get().outcomes[CLOUD]], ["sign-out", "Cotal can read its files again. You’re still signed in.", false, undefined], "it goes on to the ordinary sign-out, which only asks");
});

test("where more files are closed than were known, those are asked about next", async context => {
  const target = { path: "account.json", kind: "file", from: "0000", to: "0600" }, folder = { path: "idp", kind: "folder", from: "0000", to: "0700" };
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = refused("REVIEW_REQUIRED", { detail: { file: "session", fix: "permissions" }, repair: { targets: [target] } });
  await accounts.askSignOut(CLOUD);
  it.replies["logout-repair"] = { kind: "logout-repair", targets: [{ ...target, outcome: "changed" }] };
  it.replies["logout-review"] = refused("REVIEW_REQUIRED", { detail: { file: "session", fix: "permissions" }, repair: { targets: [folder] } });
  await accounts.confirm(CLOUD);
  const next = accounts.get().questions[CLOUD]!;
  assert.deepEqual([next.kind === "access" && next.targets, next.lead, it.sent("logout-repair").length], [[folder], "Cotal found more items it can’t open.", 1]);
});

test("files that need access by the time the person agrees are asked about, and nothing changes before a new yes", async context => {
  const target = { path: "account.json", kind: "file", from: "0000", to: "0600" }, folder = { path: "idp", kind: "folder", from: "0000", to: "0700" };
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = refused("REVIEW_REQUIRED", { detail: { file: "session", fix: "permissions" }, repair: { targets: [target] } });
  await accounts.askSignOut(CLOUD);
  it.replies["logout-repair"] = refused("REVIEW_REQUIRED", { repair: { targets: [target, folder] } });
  await accounts.confirm(CLOUD);
  const asked = accounts.get().questions[CLOUD]!;
  assert.deepEqual([asked.kind === "access" && asked.targets, asked.lead, asked.kind === "access" && asked.items.length], [[target, folder], "These items changed since you were asked. Nothing was changed.", 2]);
  assert.deepEqual([accounts.get().outcomes[CLOUD], it.sent("logout-repair").length, it.sent("logout").length], [undefined, 1, 0]);
  it.replies["logout-repair"] = { kind: "logout-repair", targets: [target, folder].map(item => ({ ...item, outcome: "changed" })) };
  it.replies["logout-review"] = review();
  await accounts.confirm(CLOUD);
  assert.deepEqual(it.sent("logout-repair").at(-1), { op: "logout-repair", idp: CLOUD, targets: [target, folder] });
  assert.deepEqual([accounts.get().questions[CLOUD]?.kind, it.sent("logout")], ["sign-out", []]);
});

test("an older background service that can't change access offers its restart", async context => {
  const target = { path: "account.json", kind: "file", from: "0000", to: "0600" };
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = refused("REVIEW_REQUIRED", { detail: { file: "session", fix: "permissions" }, repair: { targets: [target] } });
  await accounts.askSignOut(CLOUD);
  it.replies["logout-repair"] = refused("UNKNOWN_OP");
  await accounts.confirm(CLOUD);
  assert.deepEqual(accounts.get().outcomes[CLOUD]?.action, { kind: "restart-service", label: "Restart background service" });
});

test("after an access change that didn't work, Check again starts over, and a sign-out without the file is offered only where the file is known to have stayed closed", async context => {
  const target = { path: "session", kind: "file", from: "0000", to: "0600" };
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = refused("REVIEW_REQUIRED", { detail: { file: "session", fix: "permissions" }, repair: { targets: [target] } });
  await accounts.askSignOut(CLOUD);
  assert.equal(accounts.get().questions[CLOUD]?.kind, "access");
  it.replies["logout-repair"] = refused("OPERATION_FAILED", { message: "no" });
  await accounts.confirm(CLOUD);
  assert.deepEqual(accounts.get().outcomes[CLOUD]?.action, { kind: "check-access", label: "Check again" }, "nobody can tell whether it changed, so nothing smaller is offered");
  accounts.next(CLOUD);
  await settle();
  assert.deepEqual([it.sent("logout-review").at(-1), accounts.get().questions[CLOUD]?.kind], [{ op: "logout-review", idp: CLOUD }, "access"]);
  it.replies["logout-repair"] = { kind: "logout-repair", targets: [{ ...target, outcome: "not-changed" }] };
  await accounts.confirm(CLOUD);
  const { action, text } = accounts.get().outcomes[CLOUD]!;
  assert.deepEqual([action, /^Not changed\n/.test(text)], [{ kind: "check-access", label: "Check again", localFile: "session" }, true]);
  accounts.next(CLOUD);
  await settle();
  assert.deepEqual(it.sent("logout-review").at(-1), { op: "logout-review", idp: CLOUD }, "its button still starts over");
  it.replies["logout-review"] = { ...review(), mode: "local-only" };
  await accounts.askSignOut(CLOUD, "session");
  assert.deepEqual([it.sent("logout-review").at(-1), it.sent("logout")], [{ op: "logout-review", idp: CLOUD, localOnly: true }, []], "and the smaller one has a button of its own, which asks first");
});

test("a sign-out that left something to clean up says so, also where the account is gone, and looks for what is left", async context => {
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = review();
  await accounts.askSignOut(CLOUD);
  it.replies.logout = () => { it.status = working({ account: undefined }); return refused("OPERATION_PARTIAL", { message: "some spaces are left", changed: [{ kind: "local-login", idp: CLOUD, cleared: true }] as never }); };
  const looks = it.sent("repair-plan").length;
  await accounts.confirm(CLOUD);
  await settle();
  assert.deepEqual(accounts.get().outcomes[CLOUD], { text: "You're signed out on this computer. Cotal Cloud didn't confirm it, so this sign-in may stay valid there until it expires. Cotal still has to clean up after some of your spaces.", action: { kind: "none" }, problem: true });
  assert.ok(it.sent("repair-plan").length > looks, "what is left has its own card and button");
});

test("an unfinished sign-out names the spaces that didn't confirm it, and the conversations nobody saw the end of", async context => {
  const it = await started(context, undefined, given => { given.replies.spaces = { spaces: [listed("acme", "Acme Inc."), listed("team", "Team")] }; }), { accounts } = it.app;
  const end = async (revoked: boolean, detail: Record<string, unknown>) => {
    it.replies["logout-review"] = review();
    await accounts.askSignOut(CLOUD);
    it.replies.logout = () => refused("OPERATION_PARTIAL", { message: "some spaces are left", detail, changed: [...(revoked ? [{ kind: "idp-session", idp: CLOUD, revoked: true }] : []), { kind: "local-login", idp: CLOUD, cleared: true }] as never });
    await accounts.confirm(CLOUD);
    await settle();
    return accounts.get().outcomes[CLOUD]?.text;
  };
  assert.equal(await end(false, { unconfirmedSpaces: ["acme", "team"], unconfirmedConversationCount: 2 }), "You're signed out on this computer. Cotal Cloud didn't confirm it, so this sign-in may stay valid there until it expires. The spaces Acme Inc. and Team didn't confirm it either, so they may still list this computer. Cotal still has to clean up after some of your spaces. Cotal couldn't confirm that 2 saved conversations ended, so they may still be able to use their spaces.");
  assert.equal(await end(true, { unconfirmedSpaces: ["acme"] }), "You're signed out on this computer. The space Acme Inc. didn't confirm it, so it may still list this computer. Cotal still has to clean up after some of your spaces.");
  assert.equal(await end(true, {}), "You're signed out on this computer. Cotal still has to clean up after some of your spaces.");
});

test("a server that didn't confirm the sign-out leaves the list, so the message says what to type to come back", async context => {
  const server = "https://cotal.example.com/api/auth", it = await started(context, working({ account: account([], { idpUrl: server }) })), { accounts } = it.app;
  it.replies["logout-review"] = { ...review(), idp: server, spaces: [] };
  await accounts.askSignOut(server);
  it.replies.logout = () => { it.status = working({ account: undefined }); return { localLoginCleared: true, serverRevoked: false }; };
  await accounts.confirm(server);
  assert.equal(it.app.window.get().notices.at(-1)?.text, "You're signed out on this computer. cotal.example.com didn't confirm it, so this sign-in may stay valid there until it expires. To sign in there again, choose Add account in Settings and enter cotal.example.com.");
});

test("what a sign-out said goes once the person signs in there again, and only what still holds stays", async context => {
  const it = await started(context, working()), { accounts } = it.app, said = () => it.app.window.get().notices.map(({ text }) => text), out = "You're signed out. ";
  const signOut = async (more: Record<string, unknown>) => {
    it.replies["logout-review"] = { ...review(), spaces: [] };
    await accounts.askSignOut(CLOUD);
    it.replies.logout = () => { it.status = working({ account: account([], { mode: "signed-out" }) }); return { localLoginCleared: true, serverRevoked: true, ...more }; };
    await accounts.confirm(CLOUD);
  };
  const signIn = async (idp: string) => { it.replies.login = () => { it.status = working(); return { outcome: "signed-in" }; }; assert.equal(await accounts.signIn(idp), true); };
  it.app.tell("Something else.");
  await signOut({ computerRecord: "set-aside" });
  assert.equal(said().length, 2);
  assert.ok(said()[1]!.startsWith(out), said()[1]);
  await signIn(SELF);
  assert.equal(said().length, 2, "a sign-in to another account leaves it");
  await signIn(CLOUD);
  assert.deepEqual(said(), ["Something else."]);

  const open = "Cotal couldn't confirm that a saved conversation ended, so it may still be able to use its space.";
  await signOut({ computerRecord: "set-aside", unconfirmedConversationCount: 1 });
  assert.ok(said()[1]!.startsWith(`${out}${open}`), said()[1]);
  await signIn(CLOUD);
  assert.deepEqual(said(), ["Something else.", open]);

  await signOut({ computerRecord: "set-aside", unconfirmedConversationCount: 1 });
  for (const { id } of it.app.window.get().notices) it.app.untell(id);
  await signIn(CLOUD);
  assert.deepEqual(said(), [], "what the person closed doesn't come back");
});

test("a signed-out account can be taken off the list", async context => {
  const left = working({ account: { idpUrl: SELF, mode: "signed-out", hostSupport: "unknown", spaces: [] }, managers: [], agents: [] }), empty = working({ account: { mode: "signed-out", hostSupport: "unknown", spaces: [] }, managers: [], agents: [] });
  const it = await started(context, left), { accounts, operations } = it.app, key = `account:${SELF}`, listed = () => accountsHere(it.app.service.get()).map(({ idpUrl }) => idpUrl);
  const absent = { kind: "logout-review", idp: SELF, mode: "ordinary", account: { kind: "absent" }, spaces: [] };
  assert.deepEqual(listed(), [SELF]);
  it.replies["logout-review"] = absent;
  it.replies.logout = { kind: "logout", localLogin: "absent", serverRevoked: null };
  await accounts.remove(SELF);
  assert.deepEqual([it.state(key), failureOf(operations.of(key)!.error, "x").text], ["failed", "It's still on the list. Restart the background service, then try again."], "a service from before this can't do it");
  it.replies.logout = () => { it.status = empty; return { kind: "logout", localLogin: "absent", serverRevoked: null }; };
  operations.again(key);
  await settle();
  assert.deepEqual([listed(), it.state(key)], [[], undefined]);
  assert.deepEqual(it.sent("logout").at(-1), { op: "logout", idp: SELF, stopAgents: true, reviewed: { idp: SELF, mode: "ordinary", account: { kind: "absent" }, spaces: [] } });
});

test("an account that somebody signed in to meanwhile isn't removed without the usual question", async context => {
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = { kind: "logout-review", idp: CLOUD, mode: "ordinary", account: { kind: "signed-in", owner: "a".repeat(64) }, spaces: [] };
  await accounts.remove(CLOUD);
  assert.deepEqual([accounts.get().questions[CLOUD]?.kind, it.sent("logout"), it.state(KEY)], ["sign-out", [], undefined]);
});

test("an approval page that can't be opened safely ends the sign-in and says so, and one that expired isn't opened", async context => {
  const it = await started(context, working({ account: undefined })), { accounts, approvals, operations } = it.app;
  it.replies.login = undefined;
  void accounts.signIn(CLOUD);
  await settle();
  const first = it.last("login");
  first.tell({ event: "login-prompt", prompt: { verificationUriComplete: "http://cotal.cloud/device?user_code=ABCD", userCode: "ABCD" } });
  await settle();
  assert.deepEqual([first.stopped, it.state(KEY), it.called("open_browser")], [true, "failed", []]);
  assert.match(failureOf(operations.of(KEY)!.error, "x").text, /can't open the approval page safely/);
  void accounts.signIn(CLOUD);
  await settle();
  it.last("login").tell(prompt("WXYZ"));
  await settle();
  assert.equal(it.called("open_browser").length, 1);
  await it.pass(601_000);
  await approvals.open(CLOUD);
  assert.equal(it.called("open_browser").length, 1);
});
