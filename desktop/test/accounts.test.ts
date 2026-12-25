import assert from "node:assert/strict";
import { test } from "node:test";
import { failureOf } from "../src/failures.ts";
import { account, CLOUD, nothingSetUp, refused, settle, started, working } from "./stage.ts";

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

test("two accounts sign in at once and neither waits for the other", async context => {
  const it = await started(context, working({ account: undefined })), { accounts, operations } = it.app;
  it.replies.login = undefined;
  void accounts.signIn(CLOUD);
  void accounts.signIn(SELF);
  await settle();
  assert.deepEqual(it.sent("login").map(item => item.idp), [CLOUD, SELF]);
  operations.end(KEY);
  await settle();
  assert.deepEqual([it.state(KEY), it.state(`account:${SELF}`)], [undefined, "running"]);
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

test("files this account can't open are named before access to them changes", async context => {
  const target = { path: "account.json", kind: "file", from: "0000", to: "0600" };
  const it = await started(context), { accounts } = it.app;
  it.replies["logout-review"] = refused("REVIEW_REQUIRED", { detail: { file: "session", fix: "permissions" }, repair: { targets: [target] } });
  await accounts.askSignOut(CLOUD);
  const question = accounts.get().questions[CLOUD]!;
  assert.deepEqual(question.kind === "access" && question.items, ["account.json: your account can read and change it again"]);
  it.replies["logout-repair"] = { kind: "logout-repair", targets: [{ ...target, outcome: "changed" }] };
  await accounts.confirm(CLOUD);
  assert.deepEqual(it.sent("logout-repair"), [{ op: "logout-repair", idp: CLOUD, targets: [target] }]);
  assert.deepEqual(accounts.get().outcomes[CLOUD], { text: "Cotal can read its files again. You’re still signed in.", problem: false, action: { kind: "sign-out", label: "Sign out" } });
});
