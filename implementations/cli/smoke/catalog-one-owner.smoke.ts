/** Issue #11269: the same person, signed in through the old and the current Cotal Cloud address.
 *  Owner identity derives from [issuer, sub], so the two addresses are one owner: a catalog
 *  refresh through the current address must not count that person's own spaces as collisions.
 *  A real collision (a manual registration with a listed name) is still reported, by name. */
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry } from "@cotal-ai/core";
import { readMesh, recordMesh } from "@cotal-ai/workspace";

const home = mkdtempSync(join(realpathSync(tmpdir()), "cotal-one-owner-"));
const previousHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = home;

// The owner's saved state: the issuer is the old Cloud origin for both addresses, the sub is the same.
const issuer = "https://cloud.cotal.ai", sub = "person-1";
const OLD = "https://cloud.cotal.ai/api/auth", CURRENT = "https://cotal.cloud/api/auth";
// ownerKey as main derives it today: from the address's origin and the sub.
const keyOf = (idpUrl: string) => createHash("sha256").update(`${new URL(idpUrl).origin}\0${sub}`).digest("hex");
const account = (idpUrl: string) => ({ idpUrl, issuer, sub, ownerKey: keyOf(idpUrl), catalogUrl: `${new URL(idpUrl).origin}/api/spaces` });
const SLUGS = ["alpha", "beta", "gamma"];
const row = (idpUrl: string, slug: string) => ({
  id: `stable-${slug}`, slug, name: slug, kind: "team", role: "member",
  registration: {
    space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
    userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "cotal-cli" }, endpoints: { url: `${new URL(idpUrl).origin}/exchange` } },
  },
});
const snapshotFor = (idpUrl: string, slugs = SLUGS) => ({ v: 1, account: account(idpUrl), spaces: slugs.map(slug => row(idpUrl, slug)) });

let checks = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  checks++;
  if (!ok) { console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail)); process.exitCode = 1; }
  else console.log(`ok   ${name}`);
};

// A provider stub: the current address's catalog lists the same person's spaces. No network.
let current = { account: account(CURRENT), state: "updated" as const, fetchedAt: new Date().toISOString(), snapshot: snapshotFor(CURRENT) };
registry.register({
  kind: "auth-provider",
  name: "one-owner-smoke",
  async prepareSpaceCatalogs(opts: { apply?: (result: unknown) => void }) {
    opts.apply?.(current);
    return [current];
  },
} as unknown as import("@cotal-ai/core").AuthProvider);

try {
  const { importAccountComputerSpace, prepareCatalogTargets } = await import("../src/commands/sync.js");

  // Before: every registration was recorded under the OLD address's owner key.
  for (const slug of SLUGS) importAccountComputerSpace(account(OLD), row(OLD, slug));
  check("the fixture holds the person's spaces under the old address's owner", SLUGS.every(slug => readMesh(slug)?.catalogOwner === keyOf(OLD)));
  check("the two addresses give two owner keys today", keyOf(OLD) !== keyOf(CURRENT));

  // The refresh a sign-in through the current address runs.
  const { diffs } = await prepareCatalogTargets({ force: true });
  const collisions = diffs.flatMap(diff => diff.collisions);
  check("the same person's own spaces are not collisions", collisions.length === 0, { collisions });
  check("each space is still registered, once, with nothing disconnected", SLUGS.every(slug => readMesh(slug) !== undefined), SLUGS.map(slug => readMesh(slug)?.space));
  const owners = new Set(SLUGS.map(slug => readMesh(slug)?.catalogOwner));
  check("every registration belongs to one owner afterwards", owners.size === 1, [...owners]);

  // A real collision: a manual registration holds a name the catalog lists.
  recordMesh({ space: "delta", server: "nats://127.0.0.1:2", root: home, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  current = { ...current, fetchedAt: new Date().toISOString(), snapshot: snapshotFor(CURRENT, [...SLUGS, "delta"]) };
  const real = await prepareCatalogTargets({ force: true });
  const realCollisions = real.diffs.flatMap(diff => diff.collisions);
  check("a manual registration with a listed name is still reported, by name", realCollisions.length === 1 && realCollisions[0] === "delta", { realCollisions });
  check("the manual registration is never replaced", readMesh("delta")?.origin === "manual", readMesh("delta"));

  // The fold keeps the registration's own custody: the same credential file and root, no new copy.
  const kept = readMesh("alpha")!;
  check("a folded space keeps its custody root and credential path", kept.catalogRoot?.includes(keyOf(OLD)) === true && kept.userAuth?.sentinelCredsPath?.includes(keyOf(OLD)) === true, { root: kept.catalogRoot, creds: kept.userAuth?.sentinelCredsPath });
  check("a folded space now belongs to the current address's owner", kept.catalogOwner === keyOf(CURRENT), kept.catalogOwner);

  // The boundary: only the explicit Cloud alias list folds. A different provider asserting the same
  // issuer and subject must never take over these registrations.
  const OTHER = "https://evil.example/api/auth";
  const otherKey = createHash("sha256").update(`${new URL(OTHER).origin}\0${sub}`).digest("hex");
  for (const slug of ["epsilon"]) importAccountComputerSpace(account(OLD), row(OLD, slug));
  current = { account: { idpUrl: OTHER, issuer, sub, ownerKey: otherKey, catalogUrl: "https://evil.example/api/spaces" }, state: "updated", fetchedAt: new Date().toISOString(), snapshot: { v: 1, account: { idpUrl: OTHER, issuer, sub, ownerKey: otherKey, catalogUrl: "https://evil.example/api/spaces" }, spaces: [row(OTHER, "epsilon")] } } as typeof current;
  const foreign = await prepareCatalogTargets({ force: true });
  check("a non-Cloud provider asserting the same issuer and subject is a collision", foreign.diffs.flatMap(diff => diff.collisions).includes("epsilon"), foreign.diffs);
  check("the foreign provider never re-keys the person's registration", readMesh("epsilon")?.catalogOwner === keyOf(OLD), readMesh("epsilon")?.catalogOwner);

  // A different person on the current Cloud address (another subject) never folds either.
  const otherSub = "person-2";
  const otherPersonKey = createHash("sha256").update(`https://cotal.cloud\0${otherSub}`).digest("hex");
  const otherPerson = { idpUrl: CURRENT, issuer, sub: otherSub, ownerKey: otherPersonKey, catalogUrl: "https://cotal.cloud/api/spaces" };
  current = { account: otherPerson, state: "updated", fetchedAt: new Date().toISOString(), snapshot: { v: 1, account: otherPerson, spaces: [row(CURRENT, "epsilon")] } } as typeof current;
  const stranger = await prepareCatalogTargets({ force: true });
  check("another person on the same Cloud address is a collision", stranger.diffs.flatMap(diff => diff.collisions).includes("epsilon"), stranger.diffs);
  check("another person never re-keys this person's registration", readMesh("epsilon")?.catalogOwner === keyOf(OLD), readMesh("epsilon")?.catalogOwner);

  // A different stable id under the same name is a different space, never folded.
  const renamed = { ...row(CURRENT, "epsilon"), id: "stable-someone-else" };
  current = { account: account(CURRENT), state: "updated", fetchedAt: new Date().toISOString(), snapshot: { v: 1, account: account(CURRENT), spaces: [renamed] } } as typeof current;
  const idMismatch = await prepareCatalogTargets({ force: true });
  check("the same name with a different stable id is a collision", idMismatch.diffs.flatMap(diff => diff.collisions).includes("epsilon"), idMismatch.diffs);

  // A stored owner key that doesn't recompute from the old Cloud origin and this subject is not this
  // person's, even with the same issuer, Cloud address and stable id.
  const forged = { ...readMesh("epsilon")!, catalogOwner: "0".repeat(64) };
  recordMesh(forged);
  current = { account: account(CURRENT), state: "updated", fetchedAt: new Date().toISOString(), snapshot: { v: 1, account: account(CURRENT), spaces: [row(CURRENT, "epsilon")] } } as typeof current;
  const unrelated = await prepareCatalogTargets({ force: true });
  check("a stored owner key that doesn't recompute is a collision", unrelated.diffs.flatMap(diff => diff.collisions).includes("epsilon"), unrelated.diffs);
  check("that registration keeps its own owner", readMesh("epsilon")?.catalogOwner === "0".repeat(64), readMesh("epsilon")?.catalogOwner);

  // The issuer alone differs: the same person's alias key, the same Cloud address and stable id, but
  // the registration pins another issuer. It is not this account's, so it is a collision.
  importAccountComputerSpace(account(OLD), row(OLD, "zeta"));
  const pinned = readMesh("zeta")!;
  recordMesh({ ...pinned, userAuth: { ...pinned.userAuth!, idp: { ...pinned.userAuth!.idp, issuer: "https://issuer.other.example" } } });
  current = { account: account(CURRENT), state: "updated", fetchedAt: new Date().toISOString(), snapshot: { v: 1, account: account(CURRENT), spaces: [row(CURRENT, "zeta")] } } as typeof current;
  const issuerOnly = await prepareCatalogTargets({ force: true });
  check("a registration pinning another issuer is a collision", issuerOnly.diffs.flatMap(diff => diff.collisions).includes("zeta"), issuerOnly.diffs);
  check("that registration keeps the old owner", readMesh("zeta")?.catalogOwner === keyOf(OLD), readMesh("zeta")?.catalogOwner);

  // Both sessions are still signed in, so the old address refreshes too. The step above refreshed the
  // current address with only epsilon listed, which correctly removed the others; restore them first.
  current = { account: account(CURRENT), state: "updated", fetchedAt: new Date().toISOString(), snapshot: snapshotFor(CURRENT) };
  await prepareCatalogTargets({ force: true });
  check("the person's spaces are back under the current owner", SLUGS.every(slug => readMesh(slug)?.catalogOwner === keyOf(CURRENT)), SLUGS.map(slug => readMesh(slug)?.catalogOwner));
  // The old address's refresh must leave them alone: not a collision, not removed, not moved back.
  current = { account: account(OLD), state: "updated", fetchedAt: new Date().toISOString(), snapshot: snapshotFor(OLD) };
  const oldRefresh = await prepareCatalogTargets({ force: true });
  check("the old address's refresh counts the moved spaces as no collision", oldRefresh.diffs.flatMap(diff => diff.collisions).length === 0, oldRefresh.diffs);
  check("the old address's refresh never moves them back", SLUGS.every(slug => readMesh(slug)?.catalogOwner === keyOf(CURRENT)), SLUGS.map(slug => readMesh(slug)?.catalogOwner));
  check("the old address's refresh removes none of them", SLUGS.every(slug => readMesh(slug) !== undefined) && oldRefresh.diffs.every(diff => !diff.removed.some(space => SLUGS.includes(space))), oldRefresh.diffs);
} finally {
  registry.unregister("auth-provider", "one-owner-smoke");
  if (previousHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
}
console.log(`${checks} checks, ${process.exitCode ? "FAILED" : "passed"}`);
