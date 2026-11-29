import { test } from "node:test";
import assert from "node:assert/strict";
import { activeComputerAccount, catalogRefreshNotice } from "../src/model.ts";
const own = "https://cloud.cotal.ai/api/auth", other = "https://hack.cotal.ai/api/auth";
test("refresh scopes provider failures and retains old daemon behavior", () => {
  assert.match(catalogRefreshNotice({ refresh: "partial", failedProviders: [other] }, own), /hack\.cotal\.ai/);
  assert.throws(() => catalogRefreshNotice({ refresh: "partial", failedProviders: [own] }, own), /cloud\.cotal\.ai/);
  assert.throws(() => catalogRefreshNotice({ refresh: "partial" }, own), /Some space catalogs/);
  assert.throws(() => catalogRefreshNotice({ refresh: "complete", failedProviders: [], unreadable: 1 }, own), /could not be read/);
});
test("a name another registration already holds is a notice naming each space, never a failure (#11269)", () => {
  // Before: any collision threw, so a refresh that changed nothing became a full-screen failure.
  assert.doesNotThrow(() => catalogRefreshNotice({ refresh: "partial", failedProviders: [], collisions: 1, collisionSpaces: ["delta"] }, own));
  assert.equal(catalogRefreshNotice({ refresh: "partial", failedProviders: [], collisions: 1, collisionSpaces: ["delta"] }, own),
    "delta uses a name another registration on this computer already has, so it was not added. Your other spaces are up to date.");
  assert.equal(catalogRefreshNotice({ refresh: "partial", failedProviders: [], collisions: 3, collisionSpaces: ["alpha", "beta", "gamma"] }, own),
    "alpha, beta and gamma use names another registration on this computer already has, so they were not added. Your other spaces are up to date.");
  // An older service sends only the count: still a notice, never the failure.
  assert.match(catalogRefreshNotice({ refresh: "partial", failedProviders: [], collisions: 2 }, own), /were not added/);
  // A collision never hides a real refresh failure, and never offers a command or a path.
  assert.throws(() => catalogRefreshNotice({ refresh: "partial", failedProviders: [own], collisions: 1, collisionSpaces: ["delta"] }, own), /cloud\.cotal\.ai/);
  assert.match(catalogRefreshNotice({ refresh: "partial", failedProviders: [other], collisions: 1, collisionSpaces: ["delta"] }, own), /hack\.cotal\.ai.*delta uses a name/);
  for (const collisions of [1, 2]) assert.doesNotMatch(catalogRefreshNotice({ refresh: "partial", failedProviders: [], collisions, collisionSpaces: collisions === 1 ? ["delta"] : undefined }, own), /`|\bcotal\s|\/(?:Users|home)\//);
});
test("account follows active provider or the only supported account, not the last saved account", () => {
  const good = { idpUrl: own, mode: "account", hostSupport: "supported", spaces: [] };
  const dead = { idpUrl: other, mode: "account", hostSupport: "unknown", spaces: [] };
  const status = { ...dead, accounts: [good, dead] };
  for (const typed of ["https://cloud.cotal.ai", "https://cloud.cotal.ai/", `${own}/`]) {
    assert.equal(activeComputerAccount(status, typed), good);
    assert.throws(() => catalogRefreshNotice({ refresh: "partial", failedProviders: [own] }, typed), /cloud\.cotal\.ai/);
  }
  assert.equal(activeComputerAccount(status), good);
  assert.equal(activeComputerAccount(status, own), good);
  assert.equal(activeComputerAccount(status, other), dead);
  assert.equal(activeComputerAccount({ ...status, accounts: [good, { ...dead, hostSupport: "supported" }] }), undefined);
});
