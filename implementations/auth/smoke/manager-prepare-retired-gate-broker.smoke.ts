/**
 * Prepare on the caller's own retired manager gate, through the real auth service's public face on a
 * real local broker. The gate is retired the way a platform assignment end leaves it.
 *
 * Run: pnpm smoke:manager-prepare-retired-gate-broker   (needs nats-server on PATH)
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Kvm } from "@nats-io/kv";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { epAuthBucket, epgateKey, managedRetirementOpId, mintCreds, newIdentity, parseEndpointGate, remoteManagerServePrincipal, setupSpaceStreams, type RemoteManagerAuthorityMaterial } from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { deriveOwnerForIdpSubject, ensurePinnedIdp, grantActor, loadOwnerSecret, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { openAuthorityClient, type AuthorityClient } from "../src/authority-client.js";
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

const fx = await startHostedAuthFixture("prepare-retired", 1);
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
  const credentials = (body.credentials ?? {}) as Record<string, { jwt?: unknown }>;
  return Object.entries(credentials).map(([name, c]) => `${name}:${typeof c.jwt}/${typeof c.jwt === "string" ? c.jwt.length : 0}`).join(",");
}

/** The human face answers a refusal with HTTP 403 and a body of only an error sentence: it carries no
 *  typed code, so the retired state is pinned by the word in that sentence next to the status. */
function assertRetiredRefusal(answer: Answer) {
  assert.equal(answer.status, 403, `expected HTTP 403, got ${answer.status}`);
  assert.equal(answer.body.credentials, undefined, "the refusal carries credentials");
  assert.match(String(answer.body.error), /\bretired\b/, "the refusal does not name the retired state");
}

function assertStandingPair(answer: Answer) {
  assert.equal(answer.status, 200, `expected an accepted answer, got HTTP ${answer.status}`);
  const credentials = answer.body.credentials as RemoteManagerAuthorityMaterial["credentials"];
  assert.deepEqual(Object.keys(credentials), [...standing]);
}

try {
  await setupSpaceStreams({ servers: fx.servers, space: acct.space, creds: await mintCreds(acct.auth, newIdentity(), "provisioner") });
  rmSync(join(acct.stateDir, "idp.json"));
  ensurePinnedIdp(acct.stateDir, `${origin}/api/auth`);
  const ownerSecret = (await loadOwnerSecret(acct.store, acct.space))!;
  const ownerA = deriveOwnerForIdpSubject(ownerSecret, origin, "member-a");
  grantActor(acct.stateDir, { owner: ownerA, actor: "cli", scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
  service = await startAuthService({
    context: { accountPublicKey: acct.accountPublicKey, lifecycleUid: "prepare-retired-0" },
    space: acct.space, servers: fx.servers, stateDir: acct.stateDir, store: acct.store, storeIdentity: acct.store.identity,
    publicFace: { port: 0, trustedProxy: false },
  });
  const tokenA = await signIn("member-a");
  const stateA = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "member-a"), acct.space);
  const instanceId = stateA.instanceId;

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

  await cell("A prepares its own new instance: accepted, and the gate is open under A", async () => {
    assertStandingPair(await ask(tokenA, remote.remoteManagerAuthorityRequest(stateA, "cli", "prepare")));
    const gate = JSON.parse((await readGate())!.bytes.toString("utf8")) as { state: string; principal: string };
    assert.equal(gate.state, "open");
    assert.equal(gate.principal, remoteManagerServePrincipal(ownerA, instanceId));
  });

  let retired: Awaited<ReturnType<typeof readGate>>;
  await cell("A's open gate is ended the way endPlatformSupervisor ends an existing gate (set by hand: that function needs the host's issuer session)", async () => {
    const entry = (await gateKv.get(gateKey))!;
    const row = parseEndpointGate(entry.value, gateKey);
    const next = { ...row, state: "retired", op: { opId: managedRetirementOpId(stateA.lifecycleUid), kind: "retirement" } };
    parseEndpointGate(new TextEncoder().encode(JSON.stringify(next)), gateKey);
    await gateKv.update(gateKey, new TextEncoder().encode(JSON.stringify(next)), entry.revision);
    retired = await readGate();
    assert.equal(JSON.parse(retired!.bytes.toString("utf8")).state, "retired");
  });

  await cell("A prepares its own retired instance (retired from open): refused, and the answer carries no credential", async () => {
    const answer = await ask(tokenA, remote.remoteManagerAuthorityRequest(stateA, "cli", "prepare"));
    if (answer.status === 200 && answer.body.credentials !== undefined)
      assert.fail(`prepare on the caller's own retired manager gate issued credentials: ${shape(answer.body)}`);
    assertRetiredRefusal(answer);
    const now = await readGate();
    assert.ok(now && retired && now.revision === retired.revision && now.bytes.equals(retired.bytes), "the retired gate row changed");
  });
  await cell("a gate created retired before any prepare, as the absent-gate branch of endPlatformSupervisor does (set by hand): A's prepare is refused, and the answer carries no credential", async () => {
    const stateBorn = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "member-a-born"), acct.space);
    const bornKey = epgateKey("manager", stateBorn.instanceId);
    const row = {
      state: "retired", generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
      principal: remoteManagerServePrincipal(ownerA, stateBorn.instanceId), op: { opId: managedRetirementOpId(stateBorn.lifecycleUid), kind: "retirement" },
    };
    const bytes = new TextEncoder().encode(JSON.stringify(row));
    parseEndpointGate(bytes, bornKey);
    await gateKv.create(bornKey, bytes);
    const answer = await ask(tokenA, remote.remoteManagerAuthorityRequest(stateBorn, "cli", "prepare"));
    if (answer.status === 200 && answer.body.credentials !== undefined)
      assert.fail(`prepare on a gate created retired issued credentials: ${shape(answer.body)}`);
    assertRetiredRefusal(answer);
    const now = await gateKv.get(bornKey);
    assert.ok(now && Buffer.from(now.value).equals(Buffer.from(bytes)), "the retired gate row changed");
  });
} finally {
  await service?.close().catch(() => {});
  for (const c of clients) await c.close().catch(() => {});
  await new Promise<void>((r) => idp.close(() => r()));
  await fx.close();
}

console.log(`\nmanager-prepare-retired-gate-broker: ${pass} passed, ${fail} failed`);
if (fail === 0) emitSentinel({ passed: pass, failed: 0 });
process.exit(fail === 0 ? 0 : 1);
