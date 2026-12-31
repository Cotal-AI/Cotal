import assert from "node:assert/strict";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { contractDigest, endpointRegistrationBarrier, mintLifecycleUid, registerServiceInstance, serviceEndpointActor, standaloneConnectOpts, type ServiceRegistrationWitness } from "@cotal-ai/core";
import { startAuthCallout } from "../src/callout.js";
import { openConnectReader } from "../src/connect-reader.js";
import { credRowKey } from "../src/credential-ledger.js";
import { createUserTokenIssuer, generateSigningKey } from "../src/issuer.js";
import { openLifecycleRegistry, registryStores } from "../src/lifecycle-registry.js";
import { createNativeServiceCalloutAuthority } from "../src/native-service-callout.js";
import { approveNativeServiceGate, createPendingServiceGate, markNativeServiceActivated, readNativeServiceGate } from "../src/native-service-gate.js";
import { bindNativeServiceName, nativeServiceNameAuthority } from "../src/native-service-name.js";
import { loadCalloutAuth } from "../src/store.js";
import { begin, human, type ReleaseWorld } from "./_policy-release-world.js";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export async function provisionServiceCallout(world: ReleaseWorld, owner: string) {
  const { account } = world, { space, accountPublicKey } = account, instanceId = mintLifecycleUid(), endpoint = "org.example.policy-release";
  const identity = { accountPublicKey, space, owner, endpoint, instanceId };
  const actor = serviceEndpointActor(identity), lifecycleUid = mintLifecycleUid(), rootCredentialId = mintLifecycleUid();
  const registry = await openLifecycleRegistry(world.tagged.writer.nc, space), stores = registryStores(registry);
  const uid = { v: 1, kind: "native-service-uid", native: { accountPublicKey, space, lifecycleUid },
    assignment: { owner, actor, endpoint, instanceId, duty: "serve" }, creation: { operationId: mintLifecycleUid(), requestDigest: contractDigest({ fixture: true }) } };
  const mirror = { v: 1, uidDigest: contractDigest(uid) };
  await stores.recordsKv.create(`uid.${lifecycleUid}`, encode(uid));
  await stores.recordsKv.create(`lifecycle.${owner}.${actor}`, encode({ owner, actor, lifecycleUid, managerInstance: instanceId,
    processEpoch: 1, state: "active", currentCredentialId: rootCredentialId, serviceCustody: mirror }));
  await stores.authKv.create(`gate.${lifecycleUid}`, encode({ lifecycleUid, state: "open", generation: 1, serviceCustody: mirror }));
  await stores.authKv.create(credRowKey(lifecycleUid, rootCredentialId), encode({ credentialId: rootCredentialId, holderPrincipal: `${owner}.${actor}`,
    lifecycleUid, sourceChain: ["root"], state: "active", exp: Date.now() + 60_000, serviceCustody: mirror }));
  const binding = { ...identity, lifecycleUid, assignmentDigest: mirror.uidDigest };
  const name = await bindNativeServiceName(registry, identity, { v: 1, kind: "service-endpoint-host", operation: "name-bind", requestId: "a".repeat(32),
    granter: { kind: "operator", auditId: "fixture-operator" }, input: { endpoint, owner, expectedRevision: 0, claimReference: "fixture-namespace" } });
  const pending = await createPendingServiceGate(registry, binding);
  await approveNativeServiceGate(registry, binding, { expectedRevision: pending.revision, rootCredentialId,
    approvalDigest: contractDigest({ approval: binding.assignmentDigest }), nameAuthorityRevision: name.revision, approvalExpiresAt: null, callerCeiling: [] });
  const schema = { type: "object" }, document = { urn: endpoint, revision: 1, attributes: [], events: [], commands: [{ name: "read",
    class: "ephemeral", targeted: false, capability: "orders.read", inputDigest: contractDigest(schema), outputDigest: contractDigest(schema) }] };
  const manifest = { v: 1, root: contractDigest(document), members: [] };
  const artifacts = new Map([schema, document, manifest].map(value => [contractDigest(value), value]));
  const readClusterArtifact = (digest: string) => artifacts.get(digest);
  await registerServiceInstance(stores.recordsKv, { space, instanceId, spec: { endpoint, owner, clusterDigests: [contractDigest(manifest)], protocol: { v: 1 } },
    registrant: { owner }, authority: nativeServiceNameAuthority(registry, identity), readClusterArtifact,
    barrier: endpointRegistrationBarrier(stores.authKv, space, { endpoint, instanceId, opId: mintLifecycleUid(),
      serviceRegistration: { requestId: "b".repeat(32), requestDigest: contractDigest({ registration: manifest }) } }) });
  const gate = await readNativeServiceGate(registry, binding);
  assert(gate?.row.serviceAuthority.registration && gate.row.serviceAuthority.approvalDigest);
  const stamp = gate.row.serviceAuthority.registration;
  const witness: ServiceRegistrationWitness = { accountPublicKey, space, endpoint, instanceId, principal: { owner, actor, lifecycleUid }, rootCredentialId,
    approvalDigest: gate.row.serviceAuthority.approvalDigest, processEpoch: gate.row.processEpoch, registrationRevision: gate.row.registrationRevision,
    nameAuthorityRevision: name.revision, registrationRequestId: stamp.requestId, registrationProof: stamp.registrationProof };
  await markNativeServiceActivated(registry, binding, { expectedRevision: gate.revision, witness });
  const reader = await openConnectReader(world.tagged.inspector.nc, space);
  const dataAccount = { pub: accountPublicKey, signingSeed: account.auth.account.signingSeed! };
  return { witness, dataAccount, authority: createNativeServiceCalloutAuthority({ registry, reader: () => reader, dataAccount,
    resolveAssignment: async () => binding, readClusterArtifact, assertOpen: () => {} }) };
}

export async function checkServiceCustody(world: ReleaseWorld): Promise<void> {
  const { account, broker, plane } = world, grant = human(world, "outside-membership");
  const credentialId = await plane.mintConnectCredential(grant);
  await begin(world, []);
  const { witness, authority, dataAccount } = await provisionServiceCallout(world, grant.owner);
  const material = await loadCalloutAuth(account.store, account.space);
  assert(material);
  const issuer = createUserTokenIssuer({ issuer: "policy-release-service", key: await generateSigningKey() });
  const nc = await connect({ servers: broker.servers, authenticator: credsAuthenticator(new TextEncoder().encode(material.calloutCreds)) });
  const service = startAuthCallout(nc as never, { space: account.space, xkeySeed: material.xkey.seed, dataAccount,
    authAccount: { pub: material.account.pub, signingSeed: material.account.signingSeed }, token: { issuer: issuer.issuer, key: issuer.localKeySet() },
    authorizeActor: plane.authorizeConnect, recordIssuance: plane.recordIssuance, permissionsFor: () => { throw new Error("ordinary permissions must not run"); },
    serviceAuthority: authority, expectedServerIds: [nc.info!.server_id], log: () => {},
  });
  try {
    await nc.flush();
    const dial = (bearer: string) => connect({ servers: broker.servers, ...standaloneConnectOpts({ bearer, sentinelCreds: account.sentinelCreds, tls: false }), reconnect: false });
    world.checks.length = 0;
    const ordinary = await issuer.issue({ ...grant, space: account.space, credentialId });
    await assert.rejects(dial(ordinary), /authorization/i);
    assert.deepEqual(world.checks, [["admit", { kind: "person", owner: grant.owner }]]);
    const bearer = await issuer.issueServiceAccess({ witness, expiresAt: Math.floor(Date.now() / 1000) + 45 });
    const connected = await dial(bearer);
    try { await connected.flush(); }
    finally { await connected.close(); }
    assert.equal(world.checks.length, 1);
  } finally { await service.drain(); await nc.close(); }
}
