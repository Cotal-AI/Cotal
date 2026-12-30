import nodeAssert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignJWT, generateKeyPair } from "jose";
import { mintLifecycleUid } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { deriveOwnerForIdpSubject } from "../src/derive.js";
import { grantActor, grantManagedActor } from "../src/ledger.js";
import { editLiveRights, readLiveChannel, reviewLiveRights } from "../src/live-rights.js";
import type { LiveRightsAuthority } from "../src/live-rights-policy.js";
import { handleLiveRightsReview } from "../src/service-live-rights-review.js";
import { liveFileCapability, type ServiceLiveRights } from "../src/service-live-rights.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const space = "live_review_fixture";
const dir = mkdtempSync(join(tmpdir(), "live-rights-review-"));
const ownerSecret = randomBytes(32);
const keys = await generateKeyPair("EdDSA");
const issuer = "https://idp.example.test";
const cap = randomBytes(32).toString("hex");
const owner = deriveOwnerForIdpSubject(ownerSecret, issuer, "person");
const target = { owner, actor: "recipient", lifecycleUid: mintLifecycleUid() };
const routes: Pick<ServiceLiveRights, "edit" | "review"> = {
  edit: (...args) => editLiveRights(authority, ...args),
  review: (...args) => reviewLiveRights(authority, ...args),
};
const authority: LiveRightsAuthority = { dir, space, observe: async () => ({
  pluginChannelsEnabled: false, mediatedChannels: true, isCurrent: () => true, permits: () => true,
  governs: (person, target) => person.owner === target.owner,
}) };
const fail = (): never => { throw new Error("This route should only call the live rights reviewer and writer"); };
const liveRights: ServiceLiveRights = { ...routes, resolveLiveRightsCaller: fail, readLiveChannel: fail, observeChannelReads: fail, readLiveCapability: fail, readLiveFileCommand: fail, readLiveManagerCommand: fail, readLiveArtifactAccess: fail,
  current: fail, restrictions: fail, ask: fail, ownAsk: fail, channelProfile: fail };
const ctx = { badCaps: [], cap, space, dir, ownerSecret, liveRights, bridgeIdp: { issuer, audience: issuer, key: async () => keys.publicKey } };
const server = createServer((req, res) => {
  void handleLiveRightsReview(req, res, ctx, req.url === "/live-rights/review" ? "review" : "edit").catch(() => {
    res.writeHead(500).end();
  });
});

try {
  assert.equal(liveFileCapability("artifacts", "fetch-chunk"), "artifacts-read");
  assert.equal(liveFileCapability("artifacts", "list"), "artifacts");
  assert.equal(liveFileCapability("artifacts", "unshare"), undefined);
  assert.equal(liveFileCapability("artifacts", "describe"), undefined);
  assert.equal(liveFileCapability("foreign", "fetch-chunk"), undefined);
  grantActor(dir, { owner, actor: "cli", scope: [], allowSubscribe: ["review"], allowPublish: [] });
  grantManagedActor(dir, { ...target, scope: [], allowSubscribe: [], allowPublish: [], custody: { kind: "foreground" }, tokenHash: "a".repeat(64) });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}/live-rights`;
  const now = Math.floor(Date.now() / 1000);
  const sign = (subject: string, expiry: number) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA" }).setIssuer(issuer)
    .setAudience(issuer).setSubject(subject).setIssuedAt(now - 10).setExpirationTime(expiry).sign(keys.privateKey);
  const idpToken = await sign("person", now + 60);
  const send = (operation: "review" | "edit", body: object, bearer = cap) => fetch(`${host}/${operation}`, {
    method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
  });
  assert.equal((await send("review", { idpToken, target }, "invalid")).status, 401);
  assert.equal((await send("review", { idpToken: await sign("person", now - 1), target })).status, 403);
  assert.equal((await send("review", { idpToken: await sign("other", now + 60), target })).status, 403);
  assert.equal((await send("review", { idpToken, target, person: { owner } })).status, 400);
  const review = await send("review", { idpToken, target });
  assert.equal(review.status, 200);
  const { revision } = await review.json() as { revision: number };
  assert.equal(revision, 0);
  const edit = { kind: "add", operationId: "a".repeat(32), expectedRevision: revision, expiresAt: Date.now() + 30_000,
    rights: [{ kind: "channel", action: "read", channel: "review" }] };
  assert.equal((await send("edit", { idpToken, target, edit })).status, 200);
  assert.equal((await readLiveChannel(authority, { ...target, space }, "read", "review")).decision, "allowed");
  assert.equal((await send("edit", { idpToken, target, edit })).status, 200);
  const afterward = await send("review", { idpToken, target });
  assert.equal((await afterward.json() as { revision: number }).revision, 1);
  const cli = grantActor(dir, { owner, actor: "cli", scope: ["admin"], allowSubscribe: [], allowPublish: [] });
  const files = { owner, actor: "files", lifecycleUid: mintLifecycleUid() };
  grantManagedActor(dir, { ...files, parent: `${owner}.${cli.actor}`, scope: ["artifacts"], allowSubscribe: [], allowPublish: [],
    custody: { kind: "foreground" }, tokenHash: "b".repeat(64) });
  const fileReview = await send("review", { idpToken, target: files });
  assert.equal(fileReview.status, 200);
  assert.deepEqual((await fileReview.json() as { scope: string[] }).scope, ["artifacts"]);
  const cut = await send("edit", { idpToken, target: files, edit: {
    kind: "restrict", operationId: "b".repeat(32), expectedRevision: 0, rights: [{ kind: "capability", capability: "artifacts" }],
  } });
  assert.equal(cut.status, 200);
  const { grantId } = await cut.json() as { grantId: string };
  assert.equal((await send("edit", { idpToken, target: files, edit: {
    kind: "remove", operationId: "c".repeat(32), expectedRevision: 1, grantId,
  } })).status, 403);
  console.log("PASS: loopback live rights review and edit derive the reviewer from signed proof");
} finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
}
emitSentinel({ passed: counted.cells(), failed: 0 });
