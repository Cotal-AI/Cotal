import { test } from "node:test";
import assert from "node:assert/strict";
import { accountPickerLabels, conversationLogoutNotice, noServiceSetUp } from "../src/model.ts";
import { COTAL_CLOUD_IDP, isCotalCloudIdp, initialSpace, unavailableLinkNotice, approvalUrl, connectionView, refusalView, silentManagerRefusal, requireResult, onboardingLink, launchReady, machinesUrl, keptCredentialsNotice, shownSpaceLabel, shownSpaceKind, shownAccountLabel, surfaceState, DaemonRefusal, stopOutcomeView, sameProvider, disconnectSpacesForProvider, isSignedOutComputerAccount, activeComputerAccount, localOnlyLogoutConfirmationCopy, logoutConfirmationCopy, logoutFailureOutcome, type Frame } from "../src/model.ts";

test("the account picker distinguishes two unlabeled providers on one host", () => {
  const accounts = ["first", "second"].map(path => ({ provider: `https://provider.example/${path}`, host: "provider.example" }));
  assert.deepEqual(accountPickerLabels(accounts), ["https://provider.example/first", "https://provider.example/second"]);
  assert.deepEqual(accountPickerLabels(accounts.map((account, index) => ({ ...account, label: ["Work", "Personal"][index] }))), ["provider.example · Work", "provider.example · Personal"]);
});

test("sign-out identifies one or several unconfirmed conversations and an unavailable check", () => {
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 1, unconfirmedConversationsAllMemberSpaces: true }), "Cotal couldn't confirm that a saved conversation ended, so it may still be able to use its space. Its space owner can end it.");
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 2, unconfirmedConversationsAllMemberSpaces: true }), "Cotal couldn't confirm that 2 saved conversations ended, so they may still be able to use their spaces. Their space owners can end them.");
  assert.equal(conversationLogoutNotice({ conversationCheck: "unavailable" }), "Cotal couldn't check all saved conversations, so some may still be able to use their spaces.");
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 1 }), "Cotal couldn't confirm that a saved conversation ended, so it may still be able to use its space.");
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 1, conversationCleanupRetried: true, unconfirmedConversationsAllMemberSpaces: true }, "Cotal Cloud"), "Cotal couldn't confirm yet that 1 saved conversation ended. It checks again the next time you sign in to Cotal Cloud. Its space owner can end it.");
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 2, conversationCleanupRetried: true }, "Cotal Cloud"), "Cotal couldn't confirm yet that 2 saved conversations ended. It checks again the next time you sign in to Cotal Cloud.");
  assert.equal(conversationLogoutNotice({}), "");
});

test("a blank space label is the space id and a label with a character stays", () => {
  assert.equal(shownSpaceLabel(" ", "team"), "team");
  assert.equal(shownSpaceLabel("", "team"), "team");
  assert.equal(shownSpaceLabel("\n", "team"), "team");
  assert.equal(shownSpaceLabel(undefined, "team"), "team");
  assert.equal(shownSpaceLabel(" ada", "team"), " ada");
  assert.equal(shownSpaceLabel("My team", "team"), "My team");
  assert.equal(shownSpaceKind(" "), "Space");
  assert.equal(shownSpaceKind(""), "Space");
  assert.equal(shownSpaceKind("\n"), "Space");
  assert.equal(shownSpaceKind(undefined), "Space");
  assert.equal(shownSpaceKind(" ada"), "Ada");
  assert.equal(shownSpaceKind("team"), "Team");
});

test("a blank account label is the subject and a label with a character stays", () => {
  assert.equal(shownAccountLabel(" ", "user-1"), "user-1");
  assert.equal(shownAccountLabel("", "user-1"), "user-1");
  assert.equal(shownAccountLabel("\n", "user-1"), "user-1");
  assert.equal(shownAccountLabel(undefined, "user-1"), "user-1");
  assert.equal(shownAccountLabel(" ", " "), undefined);
  assert.equal(shownAccountLabel(" ada", "user-1"), " ada");
  assert.equal(shownAccountLabel("Ada", "user-1"), "Ada");
});

test("Cloud identity recognizes only the canonical and legacy auth URLs", () => {
  assert.equal(isCotalCloudIdp(COTAL_CLOUD_IDP), true);
  assert.equal(isCotalCloudIdp("https://cloud.cotal.ai/api/auth"), true);
  for (const provider of [undefined, "https://cotal.cloud/other", "https://cloud.cotal.ai/other", "http://cotal.cloud/api/auth", "https://cotal.cloud.evil.test/api/auth", "https://example.com/api/auth"]) {
    assert.equal(isCotalCloudIdp(provider), false);
  }
});

test("a link to a space the account cannot reach says so, and names the space selected instead", () => {
  const personal = { space: "mine", catalogId: "sp_mine", label: "My space", kind: "personal" };
  const team = { space: "team", catalogId: "sp_team", label: "Team", kind: "team" };
  const bare = { space: "bare", label: " " };
  assert.equal(unavailableLinkNotice([team], undefined, team), undefined, "no link, no notice");
  assert.equal(unavailableLinkNotice([team, personal], "sp_team", team), undefined, "a reachable linked space, by catalog id");
  assert.equal(unavailableLinkNotice([team], "team", team), undefined, "a reachable linked space, by name");
  assert.equal(unavailableLinkNotice([team, { ...team, space: "other" }], "sp_gone", undefined),
    "The requested space is not available to this account. Ask its owner for access, then refresh spaces.");
  assert.equal(unavailableLinkNotice([team], "sp_gone", team),
    "The requested space is not available to this account, so Team is selected instead. Ask the requested space's owner for access, then open the link again.");
  assert.equal(unavailableLinkNotice([personal, team], "sp_gone", personal),
    "The requested space is not available to this account, so My space is selected instead. Ask the requested space's owner for access, then open the link again.");
  assert.match(unavailableLinkNotice([bare], "sp_gone", bare)!, /, so bare is selected instead\./, "a space with no label shows its id");
  assert.equal(unavailableLinkNotice([team], "sp_gone", team, false),
    "The requested space is not available to this account. Ask its owner for access, then open the link again.", "a screen with no refresh button never names a selected space");
  assert.equal(unavailableLinkNotice([team], "sp_team", team, false), undefined, "a reachable linked space says nothing there either");
});

test("account targeting prefers the link, personal space, only space, then asks", () => {
  const personal = { space: "mine", catalogId: "sp_mine", label: "Mine", kind: "personal" };
  const team = { space: "team", catalogId: "sp_team", label: "Team", kind: "team" };
  assert.equal(initialSpace([personal, team], "sp_team"), "team");
  assert.equal(initialSpace([team, personal]), "mine");
  assert.equal(initialSpace([team]), "team");
  assert.equal(initialSpace([team, { ...team, space: "other" }]), undefined);
  assert.equal(initialSpace([]), undefined);
});

test("only verified service connection is presented as connected", () => {
  for (const state of ["ready", "connecting", "approval-pending", "disconnected", "refused", "unknown"]) assert.equal(connectionView(state).connected, false);
  assert.equal(connectionView("connected").connected, false);
  assert.equal(connectionView("launch-ready").connected, true);
});

test("approval guidance refers to this computer", () => {
  assert.equal(connectionView("approval-pending").description, "The space owner must approve this computer. No connection is claimed yet.");
});

test("a computer with no account stays Starting until a Manager is verified", () => {
  const none = { rows: [], anyConnected: false };
  assert.equal(surfaceState(none).word, "Needs you");
  assert.equal(surfaceState(none).title, "This computer is not set up");
  // A registered account with no assigned spaces is connected to the account, not Starting.
  assert.equal(surfaceState({ rows: [], anyConnected: false, accountKnown: true }).title, "This computer is connected to your account");
  // A verified Manager with no account rows is Connected.
  assert.equal(surfaceState({ rows: [], anyConnected: true, verified: true }).word, "Working");
  // Removing the last space leaves an account with nothing using it. That stays Connected.
  assert.equal(surfaceState({ rows: [], anyConnected: false, accountKnown: true }).word, "Working");
  assert.equal(surfaceState({ rows: [], anyConnected: false, accountKnown: true }).title, "This computer is connected to your account");
  // A daemon that answers, with no account and a Manager still starting, is Starting. Never Connected.
  assert.equal(surfaceState({ rows: [], anyConnected: false, managerStarting: true }).word, "Reconnecting");
  assert.equal(surfaceState({ rows: [], anyConnected: false, managerStarting: true }).title, "This computer is starting");
  // No account and no Manager at all was never set up.
  assert.equal(surfaceState({ rows: [], anyConnected: false }).word, "Needs you");
});

test("launch readiness requires an answering registered Manager with an available application", () => {
  for (const manager of [undefined, {}, { state: "answering" }, { state: "restarting", instanceId: "m", connectors: [{ state: "available" }] }, { state: "answering", instanceId: "m", connectors: [{ state: "unavailable" }] }]) assert.equal(launchReady(manager), false);
  assert.equal(launchReady({ state: "answering", instanceId: "m", connectors: [{ state: "available" }] }), true);
  // A Manager that lost its connection still answers its daemon, but nothing can launch through it.
  assert.equal(launchReady({ state: "answering", instanceId: "m", connectors: [{ state: "available" }], connection: { state: "offline", reason: "this computer cannot look up cotal.cloud (ENOTFOUND)" } }), false);
  assert.equal(connectionView("launch-ready").title, "This computer is connected");
  assert.equal(machinesUrl("https://cloud.cotal.ai/api/auth", "sp_636f74616c5f636c6f7564", "manager&exact"), "https://cloud.cotal.ai/machines?space=sp_636f74616c5f636c6f7564&machine=manager%26exact");
});

test("another ready space cannot hide a space this computer is set up to use", () => {
  const up = { space: "team", desired: true, observed: "connected" };
  const cloud = { space: "cotal_cloud", desired: true, observed: "connected" };
  const readySpaces = new Set(["team"]);
  assert.equal(surfaceState({ rows: [up, cloud], anyConnected: true, readySpaces }).word, "Reconnecting");
  assert.equal(surfaceState({ rows: [up, { ...cloud, observed: "refused" }], anyConnected: true, readySpaces }).word, "Needs you");
  assert.equal(surfaceState({ rows: [up, { ...cloud, observed: "unreachable" }], anyConnected: true, readySpaces }).word, "Reconnecting");
  assert.equal(surfaceState({ rows: [up, { ...cloud, desired: false, observed: "unreachable" }], anyConnected: true, readySpaces }).word, "Working");
  assert.equal(surfaceState({ rows: [{ ...up, lastRefusal: "proposal-expired" }], anyConnected: true, readySpaces }).word, "Working");
});
test("browser links reject executable schemes and embedded credentials", () => {
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "https://user:pass@example.com", "http://example.com", "http://127.0.0.1.example.com"]) assert.throws(() => approvalUrl(url));
  assert.equal(approvalUrl("https://example.com/approve?user_code=ABCD"), "https://example.com/approve?user_code=ABCD");
  assert.equal(approvalUrl("http://127.0.0.1:8080/approve"), "http://127.0.0.1:8080/approve");
});
test("a prompt, malformed version or refusal is never a successful operation", () => {
  assert.throws(() => requireResult({ v: 1, event: "login-prompt", ok: true }));
  assert.throws(() => requireResult({ v: 1, event: "result", ok: false, error: { code: "DENIED", message: "Denied" } }), /Denied/);
  assert.throws(() => requireResult({ v: 1, event: "result", ok: true }));
  assert.deepEqual(requireResult({ v: 1, event: "result", ok: true, result: { state: "ready" } }), { state: "ready" });
});

test("dashboard links prefill only public coordinates and reject secrets or duplicate keys", () => {
  assert.deepEqual(onboardingLink("cotal://connect?idp=https%3A%2F%2Fexample.com%2Fauth&space=team"), { idp: "https://example.com/auth", space: "team" });
  for (const value of ["cotal://connect?idp=https://example.com/auth&token=secret", "cotal://connect?idp=https://example.com&idp=https://other.example", "cotal://exec?idp=https://example.com", "cotal://connect?idp=file:///tmp/auth", "cotal://connect?idp=https://example.com&space=bad%20space"]) assert.throws(() => onboardingLink(value));
});

test("onboarding links never require custom-scheme URL support", () => {
  const NativeURL = globalThis.URL;
  globalThis.URL = class extends NativeURL {
    constructor(value: string | URL, base?: string | URL) {
      if (/^cotal:/i.test(String(value))) throw new Error("Custom-scheme URL parsing unavailable");
      super(value, base);
    }
  };
  try {
    for (const path of ["", "/"]) {
      assert.deepEqual(onboardingLink(`cotal://connect${path}?idp=https%3A%2F%2Fexample.com%2Fauth&space=sp_team`), { idp: "https://example.com/auth", space: "sp_team" });
    }
    assert.deepEqual(onboardingLink("COTAL://connect?idp=http%3A%2F%2F127.0.0.1%3A8080%2Fauth"), { idp: "http://127.0.0.1:8080/auth" });
  } finally { globalThis.URL = NativeURL; }
});

test("onboarding boundaries survive special-scheme normalization", () => {
  const query = "?idp=https%3A%2F%2Fexample.com%2Fauth";
  for (const target of ["CONNECT", "con%6Eect", "", "/connect", "connect:443", "connect:80", "connect:0", "connect:", "user@connect", "@connect", "user:pass@connect", "connect/path", "connect/..", "connect/%2e", "connect/a/..", "connect//", "connect\\", "connect\\..", "con\tnect", "connect."]) {
    assert.throws(() => onboardingLink(`cotal://${target}${query}`), Error, target);
  }
  for (const value of [
    `https://connect${query}`, `cotal:connect${query}`, `cotal:/connect${query}`,
    `cotal://connect${query}#fragment`, `cotal://connect${query}#`,
    `cotal://connect${query}&token=secret`, `cotal://connect${query}&idp=https://other.example`,
    `cotal://connect${query}&space=a&space=b`, `cotal://connect${query}&space=`,
    `cotal://connect${query}&space=bad%20space`, `cotal://connect${query}&space=${"x".repeat(65)}`,
    "cotal://connect", "cotal://connect?idp=javascript:alert(1)",
    "cotal://connect?idp=https%3A%2F%2Fexample.com%2Fauth%3Fx%3D1",
    "cotal://connect?idp=https%3A%2F%2Fexample.com%2Fauth%23fragment",
  ]) assert.throws(() => onboardingLink(value), Error, value);
});

test("the version mismatch says what happened, what the button does and what it costs", () => {
  assert.deepEqual(refusalView("VERSION_MISMATCH"), {
    title: "Cotal was updated",
    description: "Restart the background service to finish the update.",
    action: "connect",
    label: "Restart background service",
  });
});

test("a Manager start that was never admitted is Cotal still starting, with Check again and no Repair", () => {
  const expected = {
    title: "The agent host can't start yet",
    description: "Cotal was still starting up, so the agent host for this space was not started.",
    action: "refresh",
    label: "Check again",
  };
  assert.deepEqual(refusalView("MANAGER_START_NOT_ADMITTED"), expected);
  assert.notEqual(refusalView("MANAGER_START_NOT_ADMITTED").action, "repair");
  assert.notEqual(refusalView("MANAGER_START_NOT_ADMITTED").title, refusalView("SOME_UNKNOWN_CODE").title, "not the default screen");
});

test("the not-admitted code is read from the top-level code and from the native field", () => {
  const frame = (error: { code: string; native?: { code: string } }): Frame => ({ v: 1, event: "result", ok: false, error: { message: "Cotal was still starting up, so the Manager was not started. Try again once Cotal has finished starting.", ...error } });
  const top = (() => { try { requireResult(frame({ code: "MANAGER_START_NOT_ADMITTED" })); } catch (error) { return error as DaemonRefusal; } })();
  const native = (() => { try { requireResult(frame({ code: "LIFECYCLE_BLOCKED", native: { code: "MANAGER_START_NOT_ADMITTED" } })); } catch (error) { return error as DaemonRefusal; } })();
  assert.equal(top?.native ?? top?.code, "MANAGER_START_NOT_ADMITTED");
  assert.equal(native?.native ?? native?.code, "MANAGER_START_NOT_ADMITTED");
});

test("a Manager that could not start because the service manager was silent offers Check again with a fixed sentence", () => {
  const view = refusalView("SERVICE_MANAGER_SILENT");
  assert.deepEqual(view, {
    title: "The agent host can't start yet",
    description: "This computer's service manager didn't answer in time, so the agent host for this space can't start yet.",
    action: "refresh",
    label: "Check again",
  });
  const raw = "Linux hosted Managers require systemd-run and a running systemd user manager";
  const silent = { space: "mine", state: "refused", startupFailure: "service-manager-silent", reason: raw };
  const refusal = silentManagerRefusal(silent);
  assert.equal(refusal?.code, "SERVICE_MANAGER_SILENT");
  assert.equal(refusal?.message, view.description, "the window shows its own sentence, never the daemon's text");
  assert.ok(!/systemd|systemctl|show-environment/i.test(`${view.title} ${view.description} ${refusal?.message}`));
  assert.equal(silentManagerRefusal({ ...silent, startupFailure: "start-failed" }), undefined, "another failure keeps its own handling");
  assert.equal(silentManagerRefusal({ ...silent, state: "answering" }), undefined, "a running Manager is not refused");
  assert.equal(silentManagerRefusal(undefined), undefined);
});

test("expired credentials and pending approval refusals map to their recovery actions", () => {
  assert.deepEqual(refusalView("CREDENTIAL_EXPIRED"), {
    title: "Sign in again",
    description: "Your saved sign-in has expired. Approve this computer in your browser to reconnect.",
    action: "login",
    label: "Sign in again",
  });
  assert.deepEqual(refusalView("HANDOVER_PENDING"), {
    title: "Cotal is being updated",
    description: "Cotal is finishing an update and restarts the background service itself, so Repair changed nothing. Check again once the update is done.",
    action: "refresh",
    label: "Check again",
  });
  assert.deepEqual(refusalView("NOT_RUNNING"), {
    title: "The background service is not running",
    description: "Start it again to continue.",
    action: "install",
    label: "Start service",
  });
  assert.deepEqual(refusalView("SERVICE_STOPPED"), {
    title: "The background service is stopped",
    description: "Start it to manage agents on this computer.",
    action: "start",
    label: "Start service",
  });
  assert.deepEqual(refusalView("DISK_FULL"), {
    title: "Your disk is full",
    description: "Free up space on this computer. Cotal continues by itself once there is room.",
    action: "disk",
    label: "Check again",
  });
  assert.deepEqual(refusalView("NOT_ANSWERING"), {
    title: "The background service has not started",
    description: "Cotal asked the background service on this computer to start, and it has not answered. Repair checks why and fixes what it can.",
    action: "repair",
    label: "Repair",
  });
  assert.deepEqual(refusalView("UNREACHABLE"), {
    title: "We cannot reach your connection",
    description: "Cotal reconnects by itself when the space answers again. Details shows the reason.",
    action: "refresh",
    label: "Try again",
  });
  assert.deepEqual(refusalView("OFFLINE"), {
    title: "No internet connection",
    description: "Cotal reconnects by itself when this computer is back online.",
    action: "refresh",
    label: "Check again",
  });
  assert.deepEqual(refusalView("SPACE_UNREACHABLE"), {
    title: "Can't reach your space",
    description: "Cotal reconnects by itself when the space answers again. Details shows the reason.",
    action: "refresh",
    label: "Check again",
  });
  assert.deepEqual(refusalView("APPROVAL_PENDING"), {
    title: "Waiting for owner approval",
    description: "The space owner needs to approve this computer. Ask them to review the request, then check its status.",
    action: "refresh",
    label: "Check approval",
  });
});

test("another installation's service offers Repair, and a bare conflict is not titled as one, with no command in the window", () => {
  assert.deepEqual(refusalView("ANOTHER_INSTALLATION"), {
    title: "Another copy of Cotal runs the background service",
    description: "Repair can move it to this app. Your spaces and sign-in stay as they are.",
    action: "repair",
    label: "Repair",
  });
  assert.equal(refusalView("CONFLICT").title, "Something on this computer needs fixing", "a conflict that names no installation does not claim one");
  assert.deepEqual(refusalView("SAVED_SERVICE_IDENTITY"), {
    title: "This computer's saved registration for this space can't be used. Repair registers it again.",
    description: "", action: "repair", label: "Repair",
  });
  assert.equal(refusalView("SAVED_SERVICE_REQUEST").action, "none");
  assert.equal(refusalView("CONFLICT").action, "repair");
  const refused = () => { requireResult({ v: 1, event: "result", ok: false, error: { code: "CONFLICT", message: "the background service was set up by another Cotal installation", remedy: "run setup from /usr/local/lib/node_modules/cotal-ai/bin/cotal.js" } }); };
  assert.throws(refused, (error: { remedy?: string; message: string }) => error.remedy === undefined && !/\/usr\/local|`/.test(error.message));
});

test("linked daemon folder guidance survives removal of the local path", () => {
  const path = "/home/example/.cotal/daemon";
  const remedy = 'In your Cotal folder, "daemon" is a link. Put the real folder back in its place, or remove the link if that folder is gone, then try again.';
  assert.throws(() => requireResult({ v: 1, event: "result", ok: false, error: {
    code: "CONFLICT", message: `${path} is a symbolic link, not a daemon folder; nothing was changed`, remedy,
  } }), (error: unknown) => {
    assert.ok(error instanceof DaemonRefusal);
    assert.equal(error.code, "CONFLICT");
    assert.ok(error.message.includes(`Next: ${remedy}`));
    assert.ok(!error.message.includes(path));
    return true;
  });
});

test("kept credential notice omits file details and is empty without a well-formed entry", () => {
  assert.equal(keptCredentialsNotice({ outcome: "signed-in" }), "");
  assert.equal(keptCredentialsNotice({ outcome: "signed-in", credentialsKept: [] }), "");
  assert.equal(keptCredentialsNotice({ outcome: "signed-in", credentialsKept: [null, { space: "a" }, "x"] }), "");
  const two = keptCredentialsNotice({ credentialsKept: [{ space: "a", path: "/p/a", reason: "EACCES" }, { space: "b", path: "/p/b", reason: "it is a symbolic link" }, { path: 1 }] });
  assert.equal(two, "Cotal left a few files from your previous account in place, because it couldn't confirm they were its own.");
  assert.equal(keptCredentialsNotice({ credentialsKept: [{ space: "a", path: "/p/a", reason: "EACCES" }] }), two);
});

test("Stop again is only for a stop that was not sent, a service that could not be checked, or a held lock", () => {
  const again = (code: string, native?: string, message = "") => stopOutcomeView(new DaemonRefusal(code, message, native));
  assert.equal(again("OPERATION_UNKNOWN", "STOP_NOT_SENT")?.label, "Stop again");
  assert.equal(again("TARGET_UNAVAILABLE")?.label, "Stop again");
  assert.equal(again("LOCK_HELD", undefined, "Another operation is changing the background service. It wasn't stopped.")?.description, "Another operation is changing the background service. It wasn't stopped.");
  assert.equal(again("TARGET_UNAVAILABLE", undefined, "Run `cotal daemon stop`")?.description, "Cotal couldn't check the background service, so it wasn't stopped.");
  assert.equal(again("DAEMON_LOST"), undefined);
  assert.equal(again("OPERATION_UNKNOWN"), undefined);
  for (const code of ["CONFLICT", "TARGET_NOT_FOUND", "PERMISSION_DENIED", "PEER_UID_MISMATCH"]) assert.equal(again(code, undefined, "The background service was not stopped."), undefined, code);
});

test("an older service Stop refusal shows its sentence and has no button", () => {
  const description = "The background service is on an older version (0.189.0) that this app can't stop. Nothing was changed, and its agents keep running.";
  const refusal = new DaemonRefusal("LIFECYCLE_BLOCKED", description, "RESTART_ADMISSION_UNSUPPORTED");
  assert.deepEqual(stopOutcomeView(refusal), { description, action: "none", label: "" });
});

test("another user's background service says why it can't be stopped and offers no button", () => {
  assert.deepEqual(refusalView("PEER_UID_MISMATCH"), {
    title: "The background service on this computer belongs to another user account, so this app can't stop it.",
    description: "",
    action: "none",
    label: "",
  });
});

test("computer sign-out confirmation, signed-out account detection, and failed-disconnect outcome copy", () => {
  assert.equal(sameProvider("https://cotal.cloud", "https://cotal.cloud/api/auth/"), true);
  assert.equal(sameProvider("https://cotal.cloud/api/auth", "https://example.com/api/auth"), false);
  const spaces = disconnectSpacesForProvider(
    "https://cotal.cloud/api/auth",
    {
      idpUrl: "https://cotal.cloud",
      mode: "account",
      hostSupport: "supported",
      spaces: [
        { space: "acme-team", desired: true, observed: "connected" },
        { space: "off", desired: false, observed: "disconnected" },
        { space: "drifted", desired: false, observed: "connected" },
      ],
    },
    new Map([["direct-space", "launch-ready"], ["other-idp-space", "launch-ready"]]),
    new Map([["direct-space", "https://cotal.cloud/api/auth"], ["other-idp-space", "https://example.com/api/auth"]]),
  );
  assert.equal(spaces.length, 3);
  assert.deepEqual(spaces, ["acme-team", "drifted", "direct-space"]);
  assert.equal(isSignedOutComputerAccount(undefined), false);
  assert.equal(isSignedOutComputerAccount({ mode: "signed-out", hostSupport: "unknown", spaces: [] }), false);
  const signedOut = { idpUrl: "https://cotal.cloud/api/auth", mode: "signed-out", hostSupport: "unknown", spaces: [], accounts: [] };
  assert.equal(isSignedOutComputerAccount(signedOut), true);
  assert.equal(activeComputerAccount(signedOut), signedOut);
  assert.equal(activeComputerAccount(signedOut, "https://cotal.cloud/api/auth"), signedOut);
  assert.equal(logoutConfirmationCopy([]), "Signing out disconnects this computer from your spaces and ends your sign-in here. Your spaces come back automatically when you sign in again.");
  assert.equal(logoutConfirmationCopy(["writer-1 (Codex)"]), "Signing out stops 1 running agent (writer-1 (Codex)) and disconnects this computer from your spaces. Your spaces come back automatically when you sign in again.");
  assert.equal(logoutConfirmationCopy(["writer-1 (Codex)", "reviewer (Claude Code)"]), "Signing out stops 2 running agents (writer-1 (Codex) and reviewer (Claude Code)) and disconnects this computer from your spaces. Your spaces come back automatically when you sign in again.");
  const refusal = new DaemonRefusal(
    "MANAGER_UNAVAILABLE",
    "disconnecting research did not finish. Next: run `cotal daemon service-disconnect --space research`",
    undefined,
    "run `cotal daemon service-disconnect --space research`",
    {
      failedSpace: "research",
      stillConnectedSpaces: ["research", "ops"],
      stoppedAgents: [{ space: "acme-team", name: "writer-1", application: "codex" }],
      rawReason: "the governing auth service refused endpoint deregistration; run `cotal endpoint deregister`",
    },
  );
  const out = logoutFailureOutcome(
    refusal,
    s => ({ research: "Research", ops: "Ops" }[s] ?? s),
    a => `${a.name} (${a.application})`,
  );
  assert.equal(out.summary, "You're still signed in. Cotal couldn't disconnect Research, so it stopped signing out.\nStill connected: Research, Ops.\nThese agents were stopped: writer-1 (codex).");
  assert.ok(!out.detail.includes("cotal "), "Details omits command lines");
  assert.deepEqual(out.action, { kind: "retry", label: "Try again" });
  for (const posixPlatform of ["linux", "darwin"] as const) {
    const permOut = logoutFailureOutcome(
      new DaemonRefusal("DEPENDENCY_UNAVAILABLE", "Cotal can't read Cotal's list of your spaces on this computer, so it couldn't sign out.", undefined, undefined, { file: "account-spaces", fix: "permissions" }),
      s => s,
      a => a.name,
      posixPlatform,
    );
    assert.deepEqual(permOut.action, { kind: "fix-permissions", label: "Fix and sign out" });
    assert.equal(permOut.detail, "");
  }
  for (const [file, expectedSummary] of [
    ["account-spaces", "Cotal can't read Cotal's list of your spaces on this computer, so it couldn't sign out."],
    ["meshes", "Cotal can't read Cotal's saved space records on this computer, so it couldn't sign out."],
    ["daemon", "Cotal can't read Cotal's background service folder on this computer, so it couldn't sign out."],
    ["session", "Cotal can't read Cotal's saved sign-in on this computer, so it couldn't sign out."],
  ] as const) {
    for (const nonPosixPlatform of ["win32", "freebsd", ""] as const) {
      const winPermOut = logoutFailureOutcome(
        new DaemonRefusal("DEPENDENCY_UNAVAILABLE", "", undefined, undefined, { file, fix: "permissions" }),
        s => s,
        a => a.name,
        nonPosixPlatform,
      );
      assert.equal(winPermOut.summary, expectedSummary);
      assert.deepEqual(winPermOut.action, { kind: "local-only", label: "Sign out on this computer only", file });
    }
    const bridgeDisabledPermOut = logoutFailureOutcome(
      new DaemonRefusal("DEPENDENCY_UNAVAILABLE", expectedSummary, undefined, undefined, { file, fix: "permissions", canFixPermissions: false }),
      s => s,
      a => a.name,
      "linux",
    );
    assert.equal(bridgeDisabledPermOut.summary, expectedSummary);
    assert.deepEqual(bridgeDisabledPermOut.action, { kind: "local-only", label: "Sign out on this computer only", file });
    if (process.platform === "win32") {
      const defaultWinOut = logoutFailureOutcome(
        new DaemonRefusal("DEPENDENCY_UNAVAILABLE", expectedSummary, undefined, undefined, { file, fix: "permissions" }),
        s => s,
        a => a.name,
      );
      assert.deepEqual(defaultWinOut.action, { kind: "local-only", label: "Sign out on this computer only", file });
    }
  }
  const damagedOut = logoutFailureOutcome(
    new DaemonRefusal("DEPENDENCY_UNAVAILABLE", "Cotal's list of your spaces on this computer is damaged, so it can't disconnect them.", undefined, undefined, { file: "meshes", fix: "damaged" }),
    s => s,
    a => a.name,
  );
  assert.deepEqual(damagedOut.action, { kind: "local-only", label: "Sign out on this computer only", file: "meshes" });
  const daemonDamagedOut = logoutFailureOutcome(
    new DaemonRefusal("DEPENDENCY_UNAVAILABLE", "", undefined, undefined, { file: "daemon", fix: "damaged" }),
    s => s,
    a => a.name,
  );
  assert.equal(daemonDamagedOut.summary, "The background service's records on this computer are damaged, so Cotal can't disconnect your spaces.");
  assert.deepEqual(daemonDamagedOut.action, { kind: "local-only", label: "Sign out on this computer only", file: "daemon" });
  const stateChangedOut = logoutFailureOutcome(
    new DaemonRefusal("DEPENDENCY_UNAVAILABLE", "The local files can now be read, so nothing was changed. Sign out again if you still want to sign out.", undefined, undefined, { stateChanged: true }),
    s => s,
    a => a.name,
  );
  assert.deepEqual(stateChangedOut.action, { kind: "sign-out", label: "Sign out" });
  const localOnlyFailedNoneOut = logoutFailureOutcome(
    new DaemonRefusal("DEPENDENCY_UNAVAILABLE", "Cotal couldn't clear its saved sign-in on this computer, so you're still signed in.", undefined, undefined, { file: "session", localOnlyFailed: true }),
    s => s,
    a => a.name,
  );
  assert.equal(localOnlyFailedNoneOut.summary, "Cotal couldn't clear its saved sign-in on this computer, so you're still signed in.");
  assert.deepEqual(localOnlyFailedNoneOut.action, { kind: "none" });
  const localOnlyFailedPartialOut = logoutFailureOutcome(
    new DaemonRefusal("OPERATION_PARTIAL", "Cotal disconnected team, though it couldn't clear your saved sign-in on this computer, so you're still signed in.", undefined, undefined, { file: "session", localOnlyFailed: true, disconnectedSpaces: ["team"] }),
    s => ({ team: "My team" }[s] ?? s),
    a => a.name,
  );
  assert.equal(localOnlyFailedPartialOut.summary, "Cotal disconnected team, though it couldn't clear your saved sign-in on this computer, so you're still signed in.");
  assert.deepEqual(localOnlyFailedPartialOut.action, { kind: "none" });
  const unknownPairOut = logoutFailureOutcome(
    new DaemonRefusal("DEPENDENCY_UNAVAILABLE", "generic text at /home/alice/.cotal/daemon", undefined, undefined, { file: "daemon", fix: "unknown-fix" }),
    s => s,
    a => a.name,
  );
  assert.equal(unknownPairOut.summary, "Cotal received an unsupported local-state recovery response, so you're still signed in.");
  assert.deepEqual(unknownPairOut.action, { kind: "none" });
  const unknownFileOut = logoutFailureOutcome(
    new DaemonRefusal("UNSUPPORTED", "Cotal received an unsupported local-state recovery response, so you're still signed in.", undefined, undefined, { file: "other-file", fix: "permissions" }),
    s => s,
    a => a.name,
  );
  assert.equal(unknownFileOut.summary, "Cotal received an unsupported local-state recovery response, so you're still signed in.");
  assert.deepEqual(unknownFileOut.action, { kind: "none" });
  const pathStripped = logoutFailureOutcome(
    new DaemonRefusal("DEPENDENCY_UNAVAILABLE", "failed reading /Users/Alice Smith/Library/Application Support/Cotal/daemon/account-spaces.json and C:\\Users\\Alice Smith\\AppData\\Local\\Cotal\\daemon for 123e4567-e89b-12d3-a456-426614174000"),
    s => s,
    a => a.name,
  );
  assert.ok(!pathStripped.detail.includes("Alice Smith") && !pathStripped.detail.includes("Application Support") && !pathStripped.detail.includes("123e4567"), "Details strips spaced paths and UUIDs");
  assert.equal(localOnlyLogoutConfirmationCopy("https://cotal.cloud/api/auth", "meshes"), "This disconnects your spaces on this computer and stops any agents running in them. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud.");
  assert.equal(localOnlyLogoutConfirmationCopy("https://cotal.cloud/api/auth", "daemon"), "This disconnects your spaces on this computer and stops any agents running in them. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud.");
  assert.equal(localOnlyLogoutConfirmationCopy("https://example.com/api/auth", "session"), "This disconnects your spaces on this computer and stops any agents running in them. It does not revoke your sign-in at example.com.");
});

test("only a not-running refusal marked installed false says no background service is set up", () => {
  const rows = [
    ["installed_false", new DaemonRefusal("NOT_RUNNING", "not running", undefined, undefined, { installed: false }), true],
    ["installed_true", new DaemonRefusal("NOT_RUNNING", "not running", undefined, undefined, { installed: true }), false],
    ["installed_absent", new DaemonRefusal("NOT_RUNNING", "not running", undefined, undefined, {}), false],
    ["no_detail", new DaemonRefusal("NOT_RUNNING", "not running"), false],
    ["other_code", new DaemonRefusal("NOT_ANSWERING", "not answering", undefined, undefined, { installed: false }), false],
  ] as const;
  const wrong = rows.filter(([, error, expected]) => noServiceSetUp(error) !== expected).map(([label]) => label);
  assert.deepEqual({ rows: rows.length, wrong }, { rows: 5, wrong: [] });
});
