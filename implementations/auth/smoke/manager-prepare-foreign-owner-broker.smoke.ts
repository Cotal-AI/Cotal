/**
 * Prepare for a manager instance another member already holds, through the real auth service's public
 * face on a real local broker, with two IdP subjects in one space. B's own sign-in names A's instance id.
 *
 * Run: pnpm smoke:manager-prepare-foreign-owner-broker   (needs nats-server on PATH)
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Kvm } from "@nats-io/kv";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { dialerFor, epAuthBucket, epgateKey, mintCreds, newIdentity, remoteManagerServePrincipal, setupSpaceStreams, standaloneConnectOpts, type RemoteManagerAuthorityMaterial } from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { deriveOwnerForIdpSubject, ensurePinnedIdp, grantActor, loadOwnerSecret, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { openAuthorityClient, type AuthorityClient } from "../src/authority-client.js";
import { remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";
import * as remote from "../../manager/src/remote-authority.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

let pass = 0;
let fail = 0;
async function cell(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

const standing = ["supervisor", "executor"] as const;
const quiet = () => {};

const fx = await startHostedAuthFixture("prepare-foreign", 1);
const acct = fx.accounts[0]!;
const clients: AuthorityClient[] = [];
let service: AuthServiceHandle | undefined;

const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "prepare-idp", alg: "EdDSA" };
const idp = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
const signIn = (sub: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "prepare-idp" }).setSubject(sub).setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);

type Answer = { status: number; body: Record<string, unknown> };
/** One call to the PUBLIC face, which takes no exchange capability. */
async function ask(idpToken: string, request: unknown): Promise<Answer> {
  const response = await fetch(`${service!.publicUrl}/manager-service-authority`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

/** Name, JS type and length of each credential, never its content. */
function shape(body: Record<string, unknown>): string {
  const credentials = (body.credentials ?? {}) as Record<string, { jwt?: unknown; exp?: unknown }>;
  return Object.entries(credentials).map(([name, c]) => `${name}:${typeof c.jwt}/${typeof c.jwt === "string" ? c.jwt.length : 0}`).join(",");
}

function assertStandingPair(answer: Answer) {
  assert.equal(answer.status, 200, `expected an accepted answer, got HTTP ${answer.status}`);
  const credentials = answer.body.credentials as RemoteManagerAuthorityMaterial["credentials"];
  assert.deepEqual(Object.keys(credentials), [...standing]);
  for (const name of standing) {
    assert.equal(typeof credentials[name]?.jwt, "string", `${name} credential is not a string`);
    assert.ok(credentials[name]!.jwt.length > 0, `${name} credential is empty`);
    assert.equal(typeof credentials[name]!.exp, "number", `${name} expiry is not a number`);
  }
}

/** Connect with a credential and close at once: no publish, no request, no store call. */
async function connects(creds: string): Promise<string> {
  try {
    const nc = await dialerFor(fx.servers)({ servers: fx.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0, timeout: 5000 });
    await nc.close();
    return "the broker admitted the connection";
  } catch (e) {
    return `the broker refused the connection (${e instanceof Error ? e.name : typeof e})`;
  }
}

try {
  await setupSpaceStreams({ servers: fx.servers, space: acct.space, creds: await mintCreds(acct.auth, newIdentity(), "provisioner") });
  rmSync(join(acct.stateDir, "idp.json"));
  ensurePinnedIdp(acct.stateDir, `${origin}/api/auth`);
  const ownerSecret = (await loadOwnerSecret(acct.store, acct.space))!;
  const ownerA = deriveOwnerForIdpSubject(ownerSecret, origin, "member-a");
  const ownerB = deriveOwnerForIdpSubject(ownerSecret, origin, "member-b");
  assert.notEqual(ownerA, ownerB);
  for (const owner of [ownerA, ownerB]) grantActor(acct.stateDir, { owner, actor: "cli", scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
  service = await startAuthService({
    context: { accountPublicKey: acct.accountPublicKey, lifecycleUid: "prepare-foreign-0" },
    space: acct.space, servers: fx.servers, stateDir: acct.stateDir, store: acct.store, storeIdentity: acct.store.identity,
    publicFace: { port: 0, trustedProxy: false },
  });
  const tokenA = await signIn("member-a");
  const tokenB = await signIn("member-b");

  const stateA = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "member-a"), acct.space);
  const stateB = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "member-b"), acct.space);
  const instanceId = stateA.instanceId;
  assert.notEqual(stateB.instanceId, instanceId);
  const requestA = remote.remoteManagerAuthorityRequest(stateA, "cli", "prepare");

  const harness = await openAuthorityClient({
    server: fx.servers, space: acct.space, dataAccount: { pub: acct.auth.account.pub, signingSeed: acct.auth.account.signingSeed! },
    label: `harness:${acct.space}`, grants: () => ({ publish: [">"], subscribe: [">"] }), log: quiet,
  });
  clients.push(harness);
  const gateKv = await new Kvm(harness.nc).open(epAuthBucket(acct.space));
  const gateKey = epgateKey("manager", instanceId);
  const readGate = async () => {
    const entry = await gateKv.get(gateKey);
    return entry && { revision: entry.revision, operation: entry.operation, bytes: Buffer.from(entry.value) };
  };
  let afterSecond: Awaited<ReturnType<typeof readGate>>;
  let preparedA: RemoteManagerAuthorityMaterial | undefined;

  await cell("A prepares its own new instance: accepted, and the gate records A as principal", async () => {
    assert.equal(await readGate(), null);
    const answer = await ask(tokenA, requestA);
    assertStandingPair(answer);
    preparedA = answer.body as unknown as RemoteManagerAuthorityMaterial;
    const gate = JSON.parse((await readGate())!.bytes.toString("utf8")) as { state: string; principal: string };
    assert.equal(gate.state, "open");
    assert.equal(gate.principal, remoteManagerServePrincipal(ownerA, instanceId));
  });

  await cell("A prepares the same instance again: accepted", async () => {
    assertStandingPair(await ask(tokenA, remote.remoteManagerAuthorityRequest(stateA, "cli", "prepare")));
    afterSecond = await readGate();
    assert.ok(afterSecond, "A's gate row is missing after the second prepare");
  });

  await cell("B, signed in to the same space, prepares A's instance: refused, and the answer carries no credential", async () => {
    const answer = await ask(tokenB, remote.remoteManagerAuthorityRequest({ ...stateB, instanceId }, "cli", "prepare"));
    if (answer.status === 200 && answer.body.credentials !== undefined) {
      const seen = shape(answer.body);
      const material = answer.body as unknown as RemoteManagerAuthorityMaterial;
      const supervisorB = remote.materialCredential(material, "supervisor", stateB.identities.supervisor);
      const executorB = remote.materialCredential(material, "executor", stateB.identities.executor);
      const control = preparedA ? await connects(remote.materialCredential(preparedA, "supervisor", stateA.identities.supervisor)) : "no control credential";
      console.log(`  observation: A's own supervisor credential: ${control}`);
      console.log(`  observation: B's supervisor credential for A's instance: ${await connects(supervisorB)}`);
      console.log(`  observation: B's executor credential for A's instance: ${await connects(executorB)}`);
      assert.fail(`prepare by a second member for another member's manager instance issued credentials: ${seen}`);
    }
    assert.equal(answer.status, 403, `expected HTTP 403, got ${answer.status}`);
    assert.equal(answer.body.credentials, undefined, "the refusal carries credentials");
    assert.match(String(answer.body.error), /not serve principal/);
    assert.equal(answer.body.refusal, "instance-owned-by-another");
  });

  await cell("the 403 says why in a typed field only for the refusals that have a next step of their own (#12663)", async () => {
    const own = remote.remoteManagerAuthorityRequest(stateB, "cli", "prepare");
    grantActor(acct.stateDir, { owner: ownerB, actor: "cli", scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
    const scopeless = await ask(tokenB, own);
    assert.equal(scopeless.status, 403);
    assert.match(String(scopeless.body.error), /needs scope "supervise"/);
    assert.equal(scopeless.body.refusal, "scope-missing");
    grantActor(acct.stateDir, { owner: ownerB, actor: "cli", scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
    for (const [why, answer] of [
      ["an invalid sign-in proof", await ask("invalid", own)],
      ["an actor without a grant", await ask(tokenB, { ...own, actor: "not_granted" })],
      ["a renewal of an instance that was never registered", await ask(tokenB, remote.remoteManagerAuthorityRequest(stateB, "cli", "renew", { registrationProof: `sha256:${"0".repeat(64)}` }))],
    ] as const) {
      assert.equal(answer.status, 403, `${why}: HTTP ${answer.status}`);
      assert.equal(typeof answer.body.error, "string");
      assert.ok(!("refusal" in answer.body), `${why}: the answer carries ${JSON.stringify(answer.body.refusal)}`);
    }
  });

  await cell("after B's attempt A's gate row is unchanged and A's own renewal still succeeds", async () => {
    const now = await readGate();
    assert.ok(now && afterSecond && now.revision === afterSecond.revision && now.bytes.equals(afterSecond.bytes), "A's gate row changed after B's attempt");
    const gate = JSON.parse(now.bytes.toString("utf8")) as { registrationRevision: number; processEpoch: number };
    const registrationProof = remoteManagerCurrentRegistrationProof(acct.auth.account.signingSeed!, ownerA, requestA, gate);
    assertStandingPair(await ask(tokenA, remote.remoteManagerAuthorityRequest(stateA, "cli", "renew", { registrationProof })));
  });
} finally {
  await service?.close().catch(() => {});
  for (const c of clients) await c.close().catch(() => {});
  await new Promise<void>((r) => idp.close(() => r()));
  await fx.close();
}

console.log(`\nmanager-prepare-foreign-owner-broker: ${pass} passed, ${fail} failed`);
if (fail === 0) emitSentinel({ passed: pass, failed: 0 });
process.exit(fail === 0 ? 0 : 1);
