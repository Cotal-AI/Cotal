import { test } from "node:test";
import assert from "node:assert/strict";
import { addressToType, approvalUrl, canonicalProvider, collisionNotice, conversationLogoutNotice, COTAL_CLOUD_IDP, DaemonRefusal, type Frame, isCotalCloudIdp, keptCredentialsNotice, launchReady, logoutFailureOutcome, machinesUrl, moveFailure, onboardingLink, requireResult, sameProvider, shownAccountLabel, shownSpaceKind, shownSpaceLabel, typedProvider, takenSpaces, unreadLists, unreadNotice } from "../src/model.ts";

test("sign-out identifies one or several unconfirmed conversations and an unavailable check", () => {
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 1, unconfirmedConversationsAllMemberSpaces: true }), "Cotal couldn't confirm that a saved conversation ended, so it may still be able to use its space. Its space owner can end it.");
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 2, unconfirmedConversationsAllMemberSpaces: true }), "Cotal couldn't confirm that 2 saved conversations ended, so they may still be able to use their spaces. Their space owners can end them.");
  assert.equal(conversationLogoutNotice({ conversationCheck: "unavailable" }), "Cotal couldn't check all saved conversations, so some may still be able to use their spaces.");
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 1 }), "Cotal couldn't confirm that a saved conversation ended, so it may still be able to use its space.");
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 1, conversationCleanupRetried: true, unconfirmedConversationsAllMemberSpaces: true }, "Cotal Cloud"), "Cotal couldn't confirm yet that 1 saved conversation ended. It checks again the next time you sign in to Cotal Cloud. Its space owner can end it.");
  assert.equal(conversationLogoutNotice({ unconfirmedConversationCount: 2, conversationCleanupRetried: true }, "Cotal Cloud"), "Cotal couldn't confirm yet that 2 saved conversations ended. It checks again the next time you sign in to Cotal Cloud.");
  assert.equal(conversationLogoutNotice({}), "");
});

test("signed in again, only the conversations that no check follows are left of what a sign-out said", () => {
  const back = (result: Record<string, unknown>) => conversationLogoutNotice({ serverRevoked: false, unconfirmedSpaces: ["acme"], computerRecord: "set-aside", ...result }, "127.0.0.1:4780", undefined, { address: "http://127.0.0.1:4780", back: true });
  assert.equal(back({}), "");
  assert.equal(back({ unconfirmedConversationCount: 1 }), "Cotal couldn't confirm that a saved conversation ended, so it may still be able to use its space.");
  assert.equal(back({ unconfirmedConversationCount: 1, conversationCleanupRetried: true }), "");
  assert.equal(back({ conversationCheck: "unavailable" }), "Cotal couldn't check all saved conversations, so some may still be able to use their spaces.");
});

test("a sign-out that the account's server didn't confirm says so first, and what else is left", () => {
  const said = "You're signed out on this computer. 127.0.0.1:4780 didn't confirm it, so this sign-in may stay valid there until it expires.";
  assert.equal(conversationLogoutNotice({ serverRevoked: false }, "127.0.0.1:4780"), said);
  assert.equal(conversationLogoutNotice({ serverRevoked: false, disconnectedSpaces: ["acme"] }, "127.0.0.1:4780"), said);
  assert.equal(conversationLogoutNotice({ serverRevoked: false, unconfirmedConversationCount: 2, conversationCleanupRetried: true }, "127.0.0.1:4780"), `${said} Cotal couldn't confirm yet that 2 saved conversations ended. It checks again the next time you sign in to 127.0.0.1:4780.`);
  assert.equal(conversationLogoutNotice({ serverRevoked: true, disconnectedSpaces: ["acme"] }, "127.0.0.1:4780"), "");
  assert.equal(conversationLogoutNotice({ serverRevoked: true, disconnectedSpaces: ["acme", "team"], unconfirmedSpaces: ["acme"] }, "Cotal Cloud"), "You're signed out. The space acme didn't confirm it, so it may still list this computer.");
  assert.equal(conversationLogoutNotice({ serverRevoked: true, unconfirmedSpaces: ["acme", "team"] }, "Cotal Cloud"), "You're signed out. The spaces acme and team didn't confirm it, so they may still list this computer.");
  assert.equal(conversationLogoutNotice({ serverRevoked: false, disconnectedSpaces: ["acme", "team"], unconfirmedSpaces: ["acme"] }, "127.0.0.1:4780"), `${said} The space acme didn't confirm it either, so it may still list this computer.`);
  const labels: Record<string, string> = { acme: "Acme Inc.", team: "Team" };
  assert.equal(conversationLogoutNotice({ serverRevoked: false, unconfirmedSpaces: ["acme", "team"] }, "127.0.0.1:4780", space => labels[space]!), `${said} The spaces Acme Inc. and Team didn't confirm it either, so they may still list this computer.`);
});

test("a sign-out says what happened to a computer record that Cotal couldn't read", () => {
  const anew = "Cotal couldn't read this computer's record for this account. The account may still list this computer. If you sign in again, it's listed as a new one. You can remove the old one on the Computers page.";
  assert.equal(conversationLogoutNotice({ serverRevoked: true, computerRecord: "set-aside" }, "Cotal Cloud"), `You're signed out. ${anew}`);
  assert.equal(conversationLogoutNotice({ serverRevoked: false, computerRecord: "set-aside" }, "127.0.0.1:4780", undefined, { address: "http://127.0.0.1:4780" }),
    `You're signed out on this computer. 127.0.0.1:4780 didn't confirm it, so this sign-in may stay valid there until it expires. ${anew} To sign in there again, choose Add account in Settings and enter http://127.0.0.1:4780.`);
  assert.match(conversationLogoutNotice({ serverRevoked: true, computerRecord: "kept" }, "Cotal Cloud"), /^You're signed out\. .* it's still there\./);
  assert.match(conversationLogoutNotice({ serverRevoked: true, computerRecord: "other-version" }, "Cotal Cloud"), /Update Cotal before you sign in again\.$/);
  assert.equal(conversationLogoutNotice({ serverRevoked: true, computerRecord: "a later word" }, "Cotal Cloud"), "");
});

test("the address that a message names is the one the Add account form takes back to the same server", () => {
  for (const [provider, typed] of [["https://cotal.example.com/api/auth", "cotal.example.com"], ["https://cotal.example.com:8443/api/auth", "cotal.example.com:8443"], ["http://127.0.0.1:4780/api/auth", "http://127.0.0.1:4780"],
    ["https://cotal.example.com/team/auth", "https://cotal.example.com/team/auth"]] as const) {
    assert.equal(addressToType(provider), typed);
    assert.ok(sameProvider(typedProvider(typed), provider), typed);
  }
  assert.equal(addressToType(COTAL_CLOUD_IDP), undefined);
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

test("a blank account label leaves the host by itself and a label with a character stays", () => {
  for (const blank of [" ", "", "\n", undefined]) assert.equal(shownAccountLabel(blank), undefined);
  assert.equal(shownAccountLabel(" ada"), " ada");
  assert.equal(shownAccountLabel("Ada"), "Ada");
});

test("Cloud identity recognizes only the canonical and legacy auth URLs", () => {
  assert.equal(isCotalCloudIdp(COTAL_CLOUD_IDP), true);
  assert.equal(isCotalCloudIdp("https://cloud.cotal.ai/api/auth"), true);
  for (const provider of [undefined, "https://cotal.cloud/other", "https://cloud.cotal.ai/other", "http://cotal.cloud/api/auth", "https://cotal.cloud.evil.test/api/auth", "https://example.com/api/auth"]) {
    assert.equal(isCotalCloudIdp(provider), false);
  }
});

test("browser links reject executable schemes and embedded credentials", () => {
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "https://user:pass@example.com", "http://example.com", "http://127.0.0.1.example.com", "http://127.example.com", "http://128.0.0.1"]) assert.throws(() => approvalUrl(url));
  assert.equal(approvalUrl("https://example.com/approve?user_code=ABCD"), "https://example.com/approve?user_code=ABCD");
  for (const url of ["http://127.0.0.1:8080/approve", "http://127.0.0.2:8080/approve", "http://[::1]:8080/approve"]) assert.equal(approvalUrl(url), url);
});
test("a prompt, malformed version or refusal is never a successful operation", () => {
  assert.throws(() => requireResult({ v: 1, event: "login-prompt", ok: true }));
  assert.throws(() => requireResult({ v: 1, event: "result", ok: false, error: { code: "DENIED", message: "Denied" } }), /Denied/);
  assert.throws(() => requireResult({ v: 1, event: "result", ok: false, error: { code: "PERMISSION_DENIED" } }), { message: "The background service refused this request." });
  assert.throws(() => requireResult({ v: 1, event: "result", ok: false, error: { code: "OPERATION_UNKNOWN" } }), { message: "The background service didn't confirm this." });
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

test("the not-admitted code is read from the top-level code and from the native field", () => {
  const frame = (error: { code: string; native?: { code: string } }): Frame => ({ v: 1, event: "result", ok: false, error: { message: "Cotal was still starting up, so the Manager was not started. Try again once Cotal has finished starting.", ...error } });
  const top = (() => { try { requireResult(frame({ code: "MANAGER_START_NOT_ADMITTED" })); } catch (error) { return error as DaemonRefusal; } })();
  const native = (() => { try { requireResult(frame({ code: "LIFECYCLE_BLOCKED", native: { code: "MANAGER_START_NOT_ADMITTED" } })); } catch (error) { return error as DaemonRefusal; } })();
  assert.equal(top?.native ?? top?.code, "MANAGER_START_NOT_ADMITTED");
  assert.equal(native?.native ?? native?.code, "MANAGER_START_NOT_ADMITTED");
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

test("a review-required result preserves the review in the refusal", () => {
  const review = { kind: "logout-review", idp: COTAL_CLOUD_IDP, mode: "ordinary", account: { kind: "absent" }, spaces: [] };
  assert.throws(() => requireResult({ v: 1, event: "result", ok: false, error: { code: "REVIEW_REQUIRED", review } }),
    error => error instanceof DaemonRefusal && error.code === "REVIEW_REQUIRED" && error.review === review);
});

test("an agent can start only where an answering, reachable Manager has an app", () => {
  const manager = { state: "answering", instanceId: "m1", connectors: [{ agent: "claude", state: "available" }] };
  assert.equal(launchReady(manager), true);
  for (const wrong of [undefined, { ...manager, state: "starting" }, { ...manager, instanceId: undefined }, { ...manager, connectors: [] }, { ...manager, connectors: [{ state: "missing" }] }, { ...manager, connection: { state: "offline" } }]) assert.equal(launchReady(wrong), false, JSON.stringify(wrong));
});

test("two spellings of one sign-in address are one account", () => {
  assert.equal(canonicalProvider("https://cloud.example.com"), "https://cloud.example.com/api/auth");
  assert.equal(sameProvider("https://cloud.example.com/api/auth/", "https://cloud.example.com"), true);
  assert.equal(sameProvider("https://cloud.example.com", undefined), false);
  assert.throws(() => canonicalProvider("https://cloud.example.com/?a=1"));
  assert.equal(machinesUrl("https://cloud.example.com", "c 1", "m1"), "https://cloud.example.com/machines?space=c+1&machine=m1");
});

test("a server is taken the way a person has its address", () => {
  const SELF = "https://cloud.example.com/api/auth";
  for (const typed of ["cloud.example.com", " https://cloud.example.com/ ", "Cloud.Example.com/machines?space=acme#top", "https://cloud.example.com/api/auth/", "cloud.example.com/api/auth?from=mail"]) assert.equal(typedProvider(typed), SELF, typed);
  assert.equal(typedProvider("cotal.cloud"), COTAL_CLOUD_IDP);
  assert.equal(typedProvider("cloud.example.com:8443/spaces"), "https://cloud.example.com:8443/api/auth");
  assert.equal(typedProvider("https://example.com/cotal/auth"), "https://example.com/cotal/auth", "a sign-in address stays as it is");
  assert.equal(typedProvider("http://127.0.0.1:4000"), "http://127.0.0.1:4000/api/auth");
  assert.equal(typedProvider("https://example.com/oauth"), "https://example.com/api/auth", "a page whose name only ends in auth");
  for (const [typed, said] of [["", /: Enter a web address/], ["my server", /isn't a web address/], ["mailto:ada", /isn't a web address/], ["http://cloud.example.com", /starts with https/], ["ada@cloud.example.com", /no name or password/], ["ftp://cloud.example.com", /starts with https/]] as const)
    assert.throws(() => typedProvider(typed), said, typed);
  // A URL parser takes each of these, with "https", "mailto" or "api" as the server.
  for (const typed of ["https:/cotal.example.com", "http:/cotal.example.com", "https:cotal.example.com", "https:\\\\cotal.example.com", "https:///cotal.example.com", "ftp:/cotal.example.com", "file:/etc/passwd", "mailto:", "mailto:/ada", "javascript:/alert(1)", "/api/auth", "/machines", "//cotal.example.com"])
    assert.throws(() => typedProvider(typed), /isn't a web address/, typed);
});

test("a list that was refreshed in part names the host that failed", () => {
  const said = (whose: string) => `${whose} couldn't be refreshed. The list may be out of date.`, other = "https://cloud.example.com/api/auth";
  const notice = (result: Record<string, unknown>) => unreadNotice(unreadLists(result));
  assert.equal(notice({}), "");
  assert.equal(notice({ refresh: "complete", failedProviders: [] }), "");
  assert.equal(notice({ refresh: "failed", failedProviders: [COTAL_CLOUD_IDP, other] }), said("Your spaces from Cotal Cloud and cloud.example.com"));
  assert.equal(notice({ refresh: "failed", failedProviders: [other, "https://cloud.example.com/another"] }), said("Your spaces from cloud.example.com"), "two sign-ins at one place");
  for (const nobody of [{ refresh: "failed" }, { refresh: "partial" }, { refresh: "complete", failedProviders: [3] }, { refresh: "partial", failedProviders: ["no address"] }, { refresh: "partial", failedProviders: [""] }, { refresh: "failed", failedProviders: ["file:///x"] }]) assert.deepEqual([unreadLists(nobody), notice(nobody)], [[""], said("Some of your spaces")], JSON.stringify(nobody));
  const taken = { refresh: "partial", collisions: 1, collisionSpaces: ["acme"] };
  assert.equal(notice(taken), "", "every account gave its list");
  assert.match(collisionNotice(taken), /^acme uses a name that another space on this computer already has/);
});

test("a taken name that the service explains has a row, and only the others are in the notice", () => {
  const permit = { owner: "a".repeat(64), id: "catalog-acme", entry: "b".repeat(64) }, row = { space: "acme", label: "Acme Research", provider: COTAL_CLOUD_IDP, held: "by-hand", server: "nats://192.0.2.4:4222", selected: true, permit };
  const result = { refresh: "partial", collisions: 2, collisionSpaces: ["acme", "lab"], taken: [row] };
  assert.deepEqual(takenSpaces(result), [row]);
  assert.match(collisionNotice(result), /^lab uses a name/);
  assert.equal(collisionNotice({ ...result, collisions: 1, collisionSpaces: ["acme"] }), "");
  assert.deepEqual(takenSpaces({ taken: [{ ...row, label: " ", server: 3, selected: "yes", permit: { ...permit, entry: undefined } }] }), [{ space: "acme", label: "acme", provider: COTAL_CLOUD_IDP, held: "by-hand" }], "what makes no sense is left out");
  for (const held of ["here", "account"]) assert.deepEqual(takenSpaces({ taken: [{ space: "acme", label: "Acme", provider: COTAL_CLOUD_IDP, held, permit }] }), [{ space: "acme", label: "Acme", provider: COTAL_CLOUD_IDP, held }], `${held}: the name can't be given away`);
  for (const other of [undefined, null, "acme", {}, [null, "acme", 3, {}, { ...row, held: "somebody" }, { ...row, space: "" }, { ...row, provider: undefined }]]) assert.deepEqual(takenSpaces({ taken: other }), []);
});

test("a sign-out that stopped at one space names what is still connected and what stopped", () => {
  const out = logoutFailureOutcome(new DaemonRefusal("OPERATION_PARTIAL", "run `cotal daemon status`", undefined, undefined, { failedSpace: "b", stillConnectedSpaces: ["b"], stoppedAgents: [{ name: "writer", application: "codex" }] }), space => `Space ${space}`, item => item.name);
  assert.equal(out.summary, "You're still signed in. Cotal couldn't disconnect Space b, so it stopped signing out.\nStill connected: Space b.\nThese agents were stopped: writer.");
  assert.doesNotMatch(out.detail, /cotal daemon/);
});

test("a daemon remedy or message that names a command or a path never reaches the window", () => {
  for (const error of [
    { code: "CONFLICT", message: "the background service was set up by another Cotal installation, so this one cannot refresh it", remedy: "run `cotal daemon uninstall` then setup from /usr/lib/node_modules/cotal-ai/dist/cotal.js" },
    { code: "PERMISSION_DENIED", message: "linger could not be enabled for ada. Remove it with `cotal daemon uninstall`, enable linger with loginctl enable-linger ada and run this again" },
  ]) assert.throws(() => requireResult({ v: 1, event: "result", ok: false, error }), refusal => { assert.ok(refusal instanceof DaemonRefusal); assert.doesNotMatch(refusal.message, /`|cotal daemon|loginctl|\/usr\//); return true; });
});

test("each move failure keeps its own code, and a second one in a row gets another way on", () => {
  for (const code of ["MOVE_DESTINATION_EXISTS", "MOVE_NOT_PERMITTED", "MOVE_COPY_FAILED", "MOVE_COPY_INCOMPLETE", "MOVE_REOPEN_FAILED", "MOVE_NOT_NEEDED", "MOVE_INSTALLED_MISSING", "MOVE_OPEN_FAILED", "MOVE_QUARANTINE_KEPT"]) {
    const refusal = moveFailure(`${code}: the native sentence`);
    assert.ok(refusal instanceof DaemonRefusal, code);
    assert.deepEqual([refusal.code, refusal.native], [code, code]);
  }
  assert.equal(moveFailure("SOMETHING_ELSE: text"), "SOMETHING_ELSE: text", "only the move's own codes are read");
  assert.equal((moveFailure("MOVE_QUARANTINE_KEPT: again", "MOVE_QUARANTINE_KEPT") as DaemonRefusal).code, "MOVE_QUARANTINE_REPEATED");
  assert.equal((moveFailure("MOVE_QUARANTINE_KEPT: once", "MOVE_COPY_FAILED") as DaemonRefusal).code, "MOVE_QUARANTINE_KEPT");
});
