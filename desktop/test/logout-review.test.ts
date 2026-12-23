import assert from "node:assert/strict";
import { test } from "node:test";
import { accessResultCopy, accessTargetCopy, logoutReviewCopy, readAccessTarget, reviewedLogout, reviewFor } from "../src/logout-review.ts";

const provider = "https://cotal.cloud/api/auth";
const account = { kind: "signed-in", owner: "a".repeat(64) };
const base = { kind: "logout-review", idp: provider, mode: "ordinary", account };
const known = { space: "team", agents: [{ id: "uid_writer", name: "writer-1", application: "codex" }] };
const other = { space: "research", agents: [{ id: "uid_reviewer", name: "reviewer", application: "claude-code" }] };
const unknown = { space: "ops", agents: null };
const empty = { space: "empty", agents: [] };
const spaceName = (space: string) => ({ ops: "Ops", research: "Research" }[space] ?? space);

const cases = [
  ["empty", [empty], "Signing out disconnects this computer from your spaces and ends your sign-in here. Your spaces come back automatically when you sign in again."],
  ["known", [known], "Signing out stops 1 running agent (writer-1 (Codex)) and disconnects this computer from your spaces. Your spaces come back automatically when you sign in again."],
  ["several known", [known, other], "Signing out stops 2 running agents (writer-1 (Codex) and reviewer (Claude Code)) and disconnects this computer from your spaces. Your spaces come back automatically when you sign in again."],
  ["unknown", [unknown], "Signing out disconnects this computer from your spaces and ends your sign-in here. Your spaces come back automatically when you sign in again. Cotal couldn’t check which agents are running in Ops. Any agents there stop too."],
  ["mixed", [known, unknown, { space: "research", agents: null }], "Signing out stops 1 running agent (writer-1 (Codex)) and disconnects this computer from your spaces. Your spaces come back automatically when you sign in again. Cotal couldn’t check which agents are running in Ops and Research. Any agents there stop too."],
] as const;
for (const [label, spaces, expected] of cases) test(`sign-out review wording for ${label} rows`, () => {
  const review = reviewFor({ ...base, spaces }, { provider });
  assert.ok(review);
  assert.equal(logoutReviewCopy(review, undefined, spaceName), expected);
});

test("the access question describes only the bits added and names the Cotal folder", () => {
  for (const [kind, path, from, to, copy] of [
    ["file", "account.json", "2200", "2600", "account.json: your account can read it again"],
    ["file", "account.json", "0000", "0600", "account.json: your account can read and change it again"],
    ["folder", ".", "0200", "0700", "Cotal folder: your account can open it again"],
    ["folder", "daemon", "0000", "0700", "daemon: your account can open and change it again"],
    ["file", "account.json", "0400", "0600", "account.json: access changes from 0400 to 0600"],
  ] as const) {
    const target = readAccessTarget({ kind, path, from, to });
    assert.ok(target);
    assert.equal(accessTargetCopy(target), copy);
  }
  for (const path of ["", "/etc/a", "a/../b", "..", "a\nb", "C:/a", "a\\b"]) {
    assert.equal(readAccessTarget({ path, kind: "file", from: "0200", to: "0600" }), undefined);
  }
});

test("repair reports the first unconfirmed change and leaves subsequent files in Not changed", () => {
  const first = { path: "daemon", kind: "folder", from: "0000", to: "0700" } as const;
  const second = { path: "daemon/settings", kind: "file", from: "0200", to: "0600" } as const;
  const result = { kind: "logout-repair", targets: [{ ...first, outcome: "changed-not-confirmed" }, { ...second, outcome: "not-changed" }] };
  assert.equal(accessResultCopy(result, [first, second]), "Changed, but Cotal still can’t open it\ndaemon\n\nNot changed\ndaemon/settings");
  assert.throws(() => accessResultCopy(result, [second, first]));
  assert.equal(accessResultCopy({ kind: "logout-repair", targets: [{ ...first, outcome: "changed" }] }, [first]), undefined);
});

test("reviewed logout forwards ids only, keeping unknown and empty spaces distinct", () => {
  const review = reviewFor({ ...base, spaces: [known, unknown, empty] }, { provider });
  assert.ok(review);
  assert.deepEqual(reviewedLogout(review), { idp: provider, mode: "ordinary", account, spaces: [
    { space: "team", agents: ["uid_writer"] }, unknown, empty,
  ] });
});

test("local-only wording identifies its agents and says whether spaces stay at the provider", () => {
  const review = reviewFor({ ...base, mode: "local-only", spaces: [known, unknown] }, { provider, localFile: "session" });
  assert.ok(review);
  assert.equal(logoutReviewCopy(review, "session", spaceName), "This stops 1 running agent (writer-1 (Codex)) and disconnects your spaces on this computer. It does not revoke your sign-in at Cotal Cloud. Cotal couldn’t check which agents are running in Ops. Any agents there stop too.");
  for (const localFile of ["meshes", "daemon"] as const) {
    assert.equal(logoutReviewCopy(review, localFile, spaceName), "This stops 1 running agent (writer-1 (Codex)) and disconnects your spaces on this computer. Those spaces stay listed at Cotal Cloud until you remove this computer there. It does not revoke your sign-in at Cotal Cloud. Cotal couldn’t check which agents are running in Ops. Any agents there stop too.");
  }
  const idp = "https://example.com/api/auth";
  const emptyReview = reviewFor({ ...base, idp, mode: "local-only", spaces: [] }, { provider: idp, localFile: "session" });
  assert.ok(emptyReview);
  assert.equal(logoutReviewCopy(emptyReview, "session", spaceName), "This disconnects your spaces on this computer. It does not revoke your sign-in at example.com.");
});

test("only well-formed reviews for the selected provider and mode can enable confirmation", () => {
  for (const value of [
    { ...base, spaces: [{ space: "ops" }] },
    { ...base, spaces: [known, known] },
    { ...base, spaces: [{ ...known, agents: [...known.agents, ...known.agents] }] },
    { ...base, spaces: [], account: { kind: "unreadable" } },
    { ...base, spaces: [], account: { ...account, label: "unrecognized" } },
  ]) assert.throws(() => reviewFor(value, { provider }), /couldn’t read the sign-out review/);
  assert.throws(() => reviewFor({ ...base, spaces: [], idp: "https://example.com/api/auth" }, { provider }), /couldn’t read the sign-out review/);
  assert.throws(() => reviewFor({ ...base, spaces: [], mode: "local-only" }, { provider }), /couldn’t read the sign-out review/);
});
