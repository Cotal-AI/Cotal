import assert from "node:assert/strict";
import test from "node:test";
import { SIGN_IN_FILE_OPERATION } from "../src/state/accounts.ts";
import { CLOUD, refused, settle, Stage, working } from "./stage.ts";

const damaged = { kind: "damaged" as const, digest: "a".repeat(64), names: ["Ada"] };
const unreadable = { ...working(), signInFile: damaged };
const refuseDamage = refused("SCHEMA_INVALID", { detail: { signInFile: damaged } });

test("the shared sign-in repair has a running operation while its logout is held", async context => {
  const stage = new Stage(context, unreadable);
  const { accounts, operations } = stage.app;
  accounts.askRepair(damaged, CLOUD, "sign-out");
  const deleting = accounts.confirmRepair();
  await settle();
  assert.equal(operations.of(SIGN_IN_FILE_OPERATION)?.label, "Checking the saved sign-in file…");
  assert.equal(operations.of(SIGN_IN_FILE_OPERATION)?.way, "leave");
  assert.deepEqual(stage.sent("logout"), [{ op: "logout", idp: CLOUD, deleteDamagedSession: damaged.digest }]);
  stage.asked.find(({ body }) => body.op === "logout")!.answer({ damagedSession: "readable" });
  await deleting;
  assert.equal(operations.of(SIGN_IN_FILE_OPERATION), undefined);
});

test("Cancelling an open recovery question sends neither deletion nor sign-in", async context => {
  const stage = new Stage(context, unreadable);
  await stage.app.service.read();
  const accounts = stage.app.accounts;
  accounts.askRepair(damaged, CLOUD, "sign-in");
  assert.equal(accounts.get().confirming, true);
  accounts.cancelRepair();
  await accounts.confirmRepair();
  assert.deepEqual(stage.sent("logout"), []);
  assert.deepEqual(stage.sent("login"), []);
});

test("a refused sign-in offers recovery without opening its browser", async context => {
  const stage = new Stage(context);
  await stage.app.service.read();
  stage.replies.login = refuseDamage;
  await stage.app.accounts.signIn(CLOUD);
  assert.deepEqual(stage.app.accounts.get().repair, { issue: damaged, provider: CLOUD, intent: "sign-in" });
  assert.deepEqual(stage.sent("logout"), []);
  assert(!stage.invoked.some(({ command }) => command === "open_browser"));
});

for (const local of [false, true]) test(`sign-out refusal offers deletion without reopening sign-in: ${local ? "here" : "ordinary"}`, async context => {
  const stage = new Stage(context, unreadable);
  stage.replies["logout-review"] = refuseDamage;
  stage.replies.logout = () => { stage.status = working(); return { damagedSession: "deleted" }; };
  const accounts = stage.app.accounts;
  await accounts.askSignOut(CLOUD, local ? "session" : undefined);
  assert.deepEqual(accounts.get().repair, { issue: damaged, provider: CLOUD, intent: "sign-out" });
  accounts.askRepair(damaged, CLOUD, "sign-out");
  await accounts.confirmRepair();
  assert.deepEqual(stage.sent("logout"), [{ op: "logout", idp: CLOUD, deleteDamagedSession: damaged.digest }]);
  assert.deepEqual(stage.sent("login"), []);
});

for (const damagedSession of ["deleted", "readable"]) test(`sign-in recovery follows the ${damagedSession} result`, async context => {
  const stage = new Stage(context, unreadable);
  stage.replies.logout = () => { stage.status = working(); return { damagedSession }; };
  stage.replies.login = { outcome: "signed-in" };
  const accounts = stage.app.accounts;
  accounts.askRepair(damaged, CLOUD, "sign-in");
  await accounts.confirmRepair();
  await stage.app.operations.over(stage.app.operations.running().map(({ id }) => id));
  assert.equal(accounts.get().repair, undefined);
  assert.equal(stage.sent("login").length, damagedSession === "deleted" ? 1 : 0);
});

for (const [code, detail, expected] of [
  ["SCHEMA_INVALID", { signInFile: { kind: "incompatible" } }, "incompatible"],
  ["DEPENDENCY_UNAVAILABLE", { damagedSessionKept: true }, "retry"],
  ["UNKNOWN_FIELD", undefined, "restart-service"],
  ["OPERATION_UNKNOWN", undefined, "status"],
  ["NOT_RUNNING", undefined, "status"],
] as const) test(`deletion refused: ${code}`, async context => {
  const stage = new Stage(context, unreadable);
  stage.replies.logout = refused(code, { detail });
  const accounts = stage.app.accounts;
  accounts.askRepair(damaged, CLOUD, "sign-in");
  await accounts.confirmRepair();
  assert.equal(stage.sent("logout").length, 1, "no second request without consent");
  assert.deepEqual(stage.sent("login"), []);
  assert.equal(accounts.get().confirming, false);
  if (expected === "incompatible") assert.equal(accounts.get().repair?.issue.kind, "incompatible");
  if (expected === "retry") assert.equal(accounts.get().deleteFailed, true);
  if (expected === "restart-service") {
    assert.equal(accounts.get().repairRestart, "Restart the background service so Cotal can delete the damaged sign-in file. Nothing was changed.");
    assert.equal(accounts.get().outcomes[CLOUD], undefined);
  }
  if (expected === "status") assert.equal(stage.sent("status").length, 1);
});

test("a kept file stays on the card until a later read proves the file is readable", async context => {
  const stage = new Stage(context, unreadable);
  const { accounts, service } = stage.app;
  await service.read();
  stage.replies.logout = refused("DEPENDENCY_UNAVAILABLE", { detail: { damagedSessionKept: true } });
  accounts.askRepair(damaged, CLOUD, "sign-in");
  await accounts.confirmRepair();
  stage.status = working();
  await service.read();
  assert.equal(accounts.get().deleteFailed, true);
  stage.status = working({ signInFileReadable: true });
  await service.read();
  assert.equal(accounts.get().repair, undefined);
});

test("a plain account status does not cancel a fresh sign-out or sign-in refusal", async context => {
  const stage = new Stage(context);
  const { accounts, service } = stage.app;
  stage.replies.login = refuseDamage;
  stage.replies["logout-review"] = refuseDamage;
  await service.read();
  await accounts.askSignOut(CLOUD);
  await service.read();
  assert.equal(accounts.get().repair?.intent, "sign-out");
  await accounts.signIn(CLOUD);
  await service.read();
  assert.equal(accounts.get().repair?.intent, "sign-in");
  stage.status = working({ signInFileReadable: true });
  await service.read();
  assert.equal(accounts.get().repair, undefined);
});
