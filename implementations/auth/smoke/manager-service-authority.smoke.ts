/** Closed remote manager-service authority policy cells (broker-free). */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EpEnvelopeError, REMOTE_MANAGER_AUTHORITY_OPERATIONS, REMOTE_MANAGER_IDENTITY_NAMES, createSpaceAuth, managedRetirementOpId, mintLifecycleUid, mintPublicUserJwt, newIdentity, permissionsFor, principalKey, remoteManagerActors, remoteManagerServePrincipal, type RemoteManagerAuthorityMaterial, type RemoteManagerAuthorityRequest } from "@cotal-ai/core";
import { remoteManagerIssuerGrants } from "@cotal-ai/auth";
import { authorizeRemoteManagerMaintenance, issueRemoteManagerAuthority, parseRemoteManagerAuthorityRequest, USER_TOKEN_VIEWS } from "@cotal-ai/auth";
import { authorizeRemoteManagerRenewal } from "@cotal-ai/auth";
import { remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";
import { authorizeRemoteManagerRetirement, dispatchManagerAuthorityRequest } from "../src/service.js";
import { authorizeRetirementOperation } from "../src/auth-admin.js";
import { authorizeServeGrant, contractDigest, epgateKey, recordSpecKey, RECORD_KINDS, remoteManagerRegistrationProof, serveIssuanceGateKv, singleDocumentClosure, type EpGateState } from "@cotal-ai/core";
import { workspaceSecretStore } from "@cotal-ai/workspace";
import { grantActor } from "../src/ledger.js";
import { managerIssuanceAuthority, type ManagerIssuanceDeps } from "../src/service-manager-issuance.js";
import { reconstructRemoteManagerServeGrant, remoteManagerServeGrantFromCluster } from "../src/manager-contract.js";
import { managerClusterArtifacts } from "../../manager/src/manager-service-contract.js";

let pass = 0;
let fail = 0;
async function cell(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ FAIL: ${name}`, e); }
}
async function rejects(name: string, fn: () => unknown | Promise<unknown>, re: RegExp) {
  await cell(name, async () => {
    let error: unknown;
    try { await fn(); } catch (e) { error = e; }
    assert.ok(error instanceof Error, "expected a refusal");
    assert.match(error.message, re);
  });
}

const instanceId = mintLifecycleUid();
const lifecycleUid = mintLifecycleUid();
await cell("serve principal preserves human, platform and local owner serialization", () => {
  for (const owner of ["u_aaaaaaaaaaaaaaaaaaaaaaaaaa", "p_bbbbbbbbbbbbbbbbbbbbbbbbbb", "local"])
    assert.equal(remoteManagerServePrincipal(owner, instanceId), principalKey(owner, remoteManagerActors(instanceId).serve).key);
});
await cell("serve principal rejects malformed owner tokens", () => {
  assert.throws(() => remoteManagerServePrincipal("u_bad-owner", instanceId), /invalid owner\/actor token/);
});
await cell("serve principal rejects malformed derived actor tokens", () => {
  assert.throws(() => remoteManagerServePrincipal("local", "bad.instance"), /invalid owner\/actor token/);
});
const identities = {
  supervisor: { id: newIdentity().id },
  executor: { id: newIdentity().id },
  serve: { id: newIdentity().id },
  goalWriter: { id: newIdentity().id },
  sessionLedger: { id: newIdentity().id },
};
const request = {
  v: 1 as const,
  kind: "manager-service-authority" as const,
  operation: "prepare" as const,
  space: "demo",
  actor: "cli",
  instanceId,
  managerLifecycleUid: lifecycleUid,
  requestId: `req${mintLifecycleUid()}`,
  identities,
};
// Compare the actual stock manager document through both shipped grant builders. The record
// reader supplies registration data only; core still parses and verifies both stored artifacts.
const cluster = managerClusterArtifacts();
const digestOwner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const digestGate: EpGateState = { state: "open", space: request.space, endpoint: "manager", lifecycleUid: instanceId,
  principal: remoteManagerServePrincipal(digestOwner, instanceId), generation: 1, revision: 1,
  processEpoch: 1, registrationRevision: 2, nameAuthorityRevision: 3 };
const spec = { endpoint: "manager", owner: digestOwner, clusterDigests: [cluster.closureDigest], protocol: { v: 1 } };
const specKey = recordSpecKey(RECORD_KINDS.svc, ["manager", instanceId]);
const coreGrant = await authorizeServeGrant({ get: async key => key === specKey
  ? { operation: "PUT", value: new TextEncoder().encode(JSON.stringify(spec)), revision: 2 } : null }, {
  space: request.space, endpoint: "manager", instanceId, epoch: digestGate.processEpoch, holder: { owner: digestOwner },
  authority: { authorize: () => ({ authorized: true, revision: 3 }) }, readProcessEpoch: () => digestGate.processEpoch,
  readClusterArtifact: digest => digest === cluster.closureDigest ? cluster.manifest : digest === cluster.rootDigest ? cluster.document : undefined,
});
await cell("manager contract root and closure are distinct and the registered grant names the closure", () => {
  assert.notEqual(cluster.rootDigest, cluster.closureDigest);
  assert.equal(contractDigest(cluster.document), cluster.rootDigest);
  assert.equal(coreGrant.descriptor.clusters[0]!.digest, singleDocumentClosure(cluster.document).closureDigest);
  assert.ok(coreGrant.commands.length > 0);
});
await cell("activation pins the same closure and command authority as the registered core grant", () => {
  const grant = reconstructRemoteManagerServeGrant({ ...request, operation: "activate", contractArtifacts: [cluster.manifest, cluster.document] }, digestOwner, digestGate);
  assert.equal(grant.descriptor.clusters[0]!.digest, cluster.closureDigest);
  assert.deepEqual({ ...grant.surface }, { ...coreGrant.surface });
});
await cell("renewal grant preserves the registered closure and command authority", () => {
  const grant = remoteManagerServeGrantFromCluster(request, digestOwner,
    { closureDigest: cluster.closureDigest, document: cluster.document, raw: cluster.document }, digestGate);
  assert.equal(grant.descriptor.clusters[0]!.digest, cluster.closureDigest);
  assert.deepEqual({ ...grant.surface }, { ...coreGrant.surface });
});
// A document whose status lists an earlier output digest: both builders carry the list, and the
// descriptor names the cluster's urn and revision (SPEC 13.7 "Tolerated output").
const tolerantDocument = { ...cluster.document, commands: cluster.document.commands.map(row => row.name === "status"
  ? { ...row, toleratedOutputDigests: [singleDocumentClosure({ type: "object" }).closureDigest] } : row) };
const tolerant = { document: tolerantDocument, ...singleDocumentClosure(tolerantDocument), rootDigest: contractDigest(tolerantDocument) };
const tolerantCore = await authorizeServeGrant({ get: async key => key === specKey
  ? { operation: "PUT", value: new TextEncoder().encode(JSON.stringify({ ...spec, clusterDigests: [tolerant.closureDigest] })), revision: 2 } : null }, {
  space: request.space, endpoint: "manager", instanceId, epoch: digestGate.processEpoch, holder: { owner: digestOwner },
  authority: { authorize: () => ({ authorized: true, revision: 3 }) }, readProcessEpoch: () => digestGate.processEpoch,
  readClusterArtifact: digest => digest === tolerant.closureDigest ? tolerant.manifest : digest === tolerant.rootDigest ? tolerant.document : undefined,
});
await cell("a listed earlier output digest reaches the core grant and both manager grant builders alike", () => {
  assert.deepEqual(tolerantCore.surface.status!.toleratedOutputDigests, tolerantDocument.commands.find(row => row.name === "status")!.toleratedOutputDigests);
  const activated = reconstructRemoteManagerServeGrant({ ...request, operation: "activate", contractArtifacts: [tolerant.manifest, tolerant.document] }, digestOwner, digestGate);
  const renewed = remoteManagerServeGrantFromCluster(request, digestOwner, { closureDigest: tolerant.closureDigest, document: tolerant.document, raw: tolerant.document }, digestGate);
  for (const grant of [activated, renewed]) {
    assert.deepEqual({ ...grant.surface }, { ...tolerantCore.surface });
    assert.equal(grant.descriptor.clusters[0]!.urn, cluster.document.urn);
    assert.equal(grant.descriptor.clusters[0]!.revision, cluster.document.revision);
  }
  assert.equal(tolerantCore.descriptor.clusters[0]!.urn, cluster.document.urn);
  assert.equal(tolerantCore.descriptor.clusters[0]!.revision, cluster.document.revision);
});
const credentials = {
  supervisor: { jwt: "a.b.c", exp: 200 },
  executor: { jwt: "a.b.c", exp: 150 },
};
const registrationProof = `sha256:${"a".repeat(64)}`;
const renewal = {
  ...request, operation: "renewStandingBundle" as const, registrationProof,
  accountPublicKey: `A${"A".repeat(55)}`, processEpoch: 3,
};
await cell("standing bundle renewal carries an assigned account and process epoch", () => {
  assert.deepEqual(parseRemoteManagerAuthorityRequest(renewal), renewal);
});
await rejects("standing bundle renewal rejects a missing process fence", () =>
  parseRemoteManagerAuthorityRequest({ ...renewal, processEpoch: undefined }), /processEpoch/);
const runRenewal = {
  ...renewal, operation: "renewRunDriver" as const,
  run: { runId: `run-${"a".repeat(32)}`, holder: `manager-holder.${"c".repeat(16)}`, takeoverId: "c".repeat(16),
    epoch: 2, fencingToken: 3, driverId: newIdentity().id, mediatorId: newIdentity().id },
};
await cell("run driver renewal binds both nkeys and the takeover fence", () => {
  assert.deepEqual(parseRemoteManagerAuthorityRequest(runRenewal), runRenewal);
});
await rejects("run driver renewal rejects a missing write fence", () =>
  parseRemoteManagerAuthorityRequest({ ...runRenewal, run: { ...runRenewal.run, fencingToken: undefined } }), /fencingToken/);
const renewalOwner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const gate = { state: "open" as const, principal: `${renewalOwner}.${remoteManagerActors(instanceId).serve}`, processEpoch: 3, registrationRevision: 9 };
const renewWithProof = { ...renewal, registrationProof: remoteManagerCurrentRegistrationProof("test-only-proof", renewalOwner, renewal, gate) };
const runWithProof = { ...runRenewal, registrationProof: renewWithProof.registrationProof };
const observedRun = { ...runRenewal.run, state: "running" as const, instanceId };
const verifyRenewal = (candidate: typeof renewWithProof | typeof runWithProof, overrides: {
  owner?: string; accountPublicKey?: string; gate?: typeof gate | null; run?: typeof observedRun | null;
} = {}) => authorizeRemoteManagerRenewal({
  request: candidate, owner: overrides.owner ?? renewalOwner, space: "demo",
  accountPublicKey: overrides.accountPublicKey ?? renewal.accountPublicKey, proofSecret: "test-only-proof",
  observeManagerGate: async () => overrides.gate === undefined ? gate : overrides.gate,
  observeRun: async () => overrides.run === undefined ? observedRun : overrides.run,
});
await cell("current registration allows the five-identity renewal request", () => verifyRenewal(renewWithProof));
await rejects("foreign account refuses before signing", () => verifyRenewal(renewWithProof, { accountPublicKey: `A${"B".repeat(55)}` }), /account/);
await rejects("stale process epoch refuses before signing", () => verifyRenewal(renewWithProof, { gate: { ...gate, processEpoch: 4 } }), /serve epoch 3 is stale; current is 4/);
await rejects("foreign owner refuses before signing", () => verifyRenewal(renewWithProof, { owner: "u_bbbbbbbbbbbbbbbbbbbbbbbbbb" }), /not serve principal/);
await rejects("malformed renewal owner uses the principal token validator", () =>
  verifyRenewal(renewWithProof, { owner: "u_bad-owner" }), /invalid owner\/actor token/);
await rejects("missing gate refuses before signing", () => verifyRenewal(renewWithProof, { gate: null }), /no current open manager gate/);
await cell("activated run allows same takeover and write fence", () => verifyRenewal(runWithProof));
await rejects("superseded run holder refuses before signing", () => verifyRenewal(runWithProof, { run: { ...observedRun, holder: "successor" } }), /activated run/);
await rejects("superseded run fencing token refuses before signing", () => verifyRenewal(runWithProof, { run: { ...observedRun, fencingToken: 4 } }), /activated run/);
await rejects("unproven run activation refuses before signing", () => verifyRenewal(runWithProof, { run: null }), /activated run/);
await rejects("missing host authorization refuses renewal before issuer callback", () => issueRemoteManagerAuthority({
  request: renewWithProof, owner: renewalOwner, scope: ["supervise"], issue: async () => { throw new Error("issuer was called"); },
}), /host-owned/);
await cell("issuer sees only authorized standing coordinates and returns all five named credentials", async () => {
  let authorized = false;
  const all = { ...credentials, serve: credentials.supervisor, goalWriter: credentials.supervisor, sessionLedger: credentials.supervisor };
  const result = await issueRemoteManagerAuthority({
    request: renewWithProof, owner: renewalOwner, scope: ["supervise"],
    authorizeRenewal: async ({ owner, request: seen }) => {
      await verifyRenewal(seen as typeof renewWithProof, { owner }); authorized = true;
    },
    issue: async ({ request: seen }) => {
      assert.equal(authorized, true);
      assert.equal(seen.accountPublicKey, renewal.accountPublicKey);
      return { credentials: all };
    },
  });
  assert.deepEqual(result.credentials, all);
  assert.equal(result.processEpoch, 3);
  assert.equal(result.accountPublicKey, renewal.accountPublicKey);
});
await rejects("partial standing bundle is never returned to a caller", () => issueRemoteManagerAuthority({
  request: renewWithProof, owner: renewalOwner, scope: ["supervise"], authorizeRenewal: async () => {},
  issue: async () => ({ credentials }),
}), /required credential serve/);
await rejects("extra credential is never returned with a standing bundle", () => issueRemoteManagerAuthority({
  request: renewWithProof, owner: renewalOwner, scope: ["supervise"], authorizeRenewal: async () => {},
  issue: async () => ({ credentials: { ...credentials, serve: credentials.supervisor,
    goalWriter: credentials.supervisor, sessionLedger: credentials.supervisor, sessionServing: credentials.supervisor } }),
}), /outside its closed profile set/);
await cell("run renewal echoes its exact activated coordinates", async () => {
  const result = await issueRemoteManagerAuthority({
    request: runWithProof, owner: renewalOwner, scope: ["supervise"],
    authorizeRenewal: async ({ request: seen }) => verifyRenewal(seen as typeof runWithProof),
    issue: async () => ({ credentials: { runDriver: credentials.supervisor, runMediator: credentials.executor } }),
  });
  assert.deepEqual(result.run, runRenewal.run);
  assert.deepEqual(Object.keys(result.credentials), ["runDriver", "runMediator"]);
});
await rejects("run renewal never accepts the same nkey as a standing connection", () => issueRemoteManagerAuthority({
  request: { ...runWithProof, run: { ...runWithProof.run, driverId: identities.supervisor.id } },
  owner: renewalOwner, scope: ["supervise"], authorizeRenewal: async () => {}, issue: async () => ({ credentials }),
}), /identities must be distinct/);
await rejects("run renewal cannot omit a separately activated mediator nkey", () => parseRemoteManagerAuthorityRequest({
  ...runWithProof, run: { ...runWithProof.run, mediatorId: undefined },
}), /mediatorId/);
await rejects("standing renewal cannot carry run coordinates", () => parseRemoteManagerAuthorityRequest({
  ...renewWithProof, run: runWithProof.run,
}), /must not carry run/);
await rejects("run renewal cannot carry profile or grant input", () => parseRemoteManagerAuthorityRequest({
  ...runWithProof, profile: "run-operator",
}), /unknown field/);
const retirementTarget = { owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: "worker", lifecycleUid: mintLifecycleUid() };
const retirement = {
  id: newIdentity().id,
  target: retirementTarget,
  opId: managedRetirementOpId(retirementTarget.lifecycleUid),
  serveEpoch: 7,
};
const retireRequest = { ...request, operation: "retire" as const, registrationProof, retirement };

await rejects("spawn-only cannot issue manager-service authority", () => issueRemoteManagerAuthority({
  request, owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", scope: ["spawn"], issue: async () => ({ credentials }),
}), /scope "supervise"/);
await rejects("admin without supervise cannot issue manager-service authority", () => issueRemoteManagerAuthority({
  request, owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", scope: ["admin"], issue: async () => ({ credentials }),
}), /scope "supervise"/);
await cell("supervise alone passes the dedicated gate", async () => {
  const material = await issueRemoteManagerAuthority({
    request, owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", scope: ["supervise"], now: () => 10,
    issue: async () => ({ credentials }),
  });
  assert.equal(material.owner, "u_aaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.deepEqual(material.actors, remoteManagerActors(instanceId));
  assert.equal(material.expiresAt, 150_000);
});
await cell("renew accepts the refreshed supervisor and executor pair without unrelated standing credentials", async () => {
  const material = await issueRemoteManagerAuthority({
    request: { ...request, operation: "renew", registrationProof },
    owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    scope: ["supervise"],
    now: () => 10,
    issue: async () => ({ credentials }),
  });
  assert.deepEqual(Object.keys(material.credentials), ["supervisor", "executor"]);
  assert.equal(material.expiresAt, 150_000);
});
await rejects("raw profile/view strings are refused by the core permission builder", () =>
  permissionsFor("manager-service" as never, "demo", { owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: "cli", connId: newIdentity().id }, {}), /not a generic profile/);
await cell("manager-service is a closed view name but cannot become a connect profile", () => {
  assert.equal(USER_TOKEN_VIEWS.includes("manager-service"), true);
});
await rejects("unknown request fields are refused", () => parseRemoteManagerAuthorityRequest({ ...request, profile: "provisioner" }), /unknown field/);
await rejects("unknown operations are refused", () => parseRemoteManagerAuthorityRequest({ ...request, operation: "mint" }), /operation must/);
const owner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const maintenance = {
  v: 1 as const, kind: "manager-service-maintenance" as const, operation: "evict-family-principal" as const,
  space: request.space, actor: request.actor, instanceId, managerLifecycleUid: lifecycleUid,
  requestId: `maintain${mintLifecycleUid()}`, identities, targetInstanceId: instanceId,
  principals: [`${owner}.manager_goal_${instanceId}`],
};
await cell("host maintenance admits an enumerated holder in the caller instance family", async () => {
  assert.deepEqual((await authorizeRemoteManagerMaintenance({
    request: maintenance, owner, scope: ["supervise"], space: request.space,
    observeManagerGate: async () => ({ state: "open", principal: `${owner}.manager_serve_${instanceId}`, processEpoch: 0, registrationRevision: 1 }),
    scanner: { scanEndpointCredentialFamily: async () => [{ key: `epcred.manager.${instanceId}.sha256-a`, data: new TextEncoder().encode(JSON.stringify({ credentialId: "sha256-a", holderPrincipal: maintenance.principals[0], lifecycleUid: instanceId, endpoint: "manager", sourceChain: ["root"], state: "active", exp: 200 })), seq: 1, op: "PUT" }] } as never,
  })).principals, maintenance.principals);
});
await rejects("host maintenance refuses a principal outside the caller instance family", () => authorizeRemoteManagerMaintenance({
  request: { ...maintenance, principals: [`${owner}.foreign`] }, owner, scope: ["supervise"], space: request.space,
  observeManagerGate: async () => ({ state: "open", principal: `${owner}.manager_serve_${instanceId}`, processEpoch: 0, registrationRevision: 1 }),
  scanner: { scanEndpointCredentialFamily: async () => [{ key: `epcred.manager.${instanceId}.sha256-a`, data: new TextEncoder().encode(JSON.stringify({ credentialId: "sha256-a", holderPrincipal: maintenance.principals[0], lifecycleUid: instanceId, endpoint: "manager", sourceChain: ["root"], state: "active", exp: 200 })), seq: 1, op: "PUT" }] } as never,
}), /outside that family/);
await rejects("retire requires its closed operation object", () => parseRemoteManagerAuthorityRequest({ ...retireRequest, retirement: undefined }), /retire requires retirement exactly/);
await rejects("retire refuses unknown operation fields", () => parseRemoteManagerAuthorityRequest({ ...retireRequest, retirement: { ...retirement, profile: "admin" } }), /exactly/);
await rejects("retire requires a stable lifecycle opId", () => parseRemoteManagerAuthorityRequest({ ...retireRequest, retirement: { ...retirement, opId: "not-valid" } }), /opId/);
await rejects("retire refuses a different valid opId for the same lifecycle", () => parseRemoteManagerAuthorityRequest({ ...retireRequest, retirement: { ...retirement, opId: mintLifecycleUid() } }), /derived terminal operation id/);
await rejects("the terminal rail refuses a different valid opId for the broker-pinned target", () => authorizeRetirementOperation(retirementTarget.lifecycleUid, mintLifecycleUid()), /not the derived terminal operation .* nothing was applied/);
await cell("the terminal rail accepts the target lifecycle's derived operation", () => authorizeRetirementOperation(retirementTarget.lifecycleUid, retirement.opId));
await rejects("retire requires a non-negative safe serve epoch", () => parseRemoteManagerAuthorityRequest({ ...retireRequest, retirement: { ...retirement, serveEpoch: -1 } }), /serveEpoch/);
await rejects("retire requires a derived target owner", () => parseRemoteManagerAuthorityRequest({ ...retireRequest, retirement: { ...retirement, target: { ...retirementTarget, owner: "local" } } }), /derived owner/);
await rejects("retire requires a subject-safe target actor", () => parseRemoteManagerAuthorityRequest({ ...retireRequest, retirement: { ...retirement, target: { ...retirementTarget, actor: "bad.actor" } } }), /single NATS-safe token/);
await rejects("missing identity family members are refused", () => parseRemoteManagerAuthorityRequest({ ...request, identities: { supervisor: identities.supervisor } }), /identities must contain exactly/);
await rejects("the retirement requester nkey cannot collapse into a standing identity", () => issueRemoteManagerAuthority({
  request: { ...retireRequest, retirement: { ...retirement, id: identities.serve.id } }, owner: retirementTarget.owner, scope: ["supervise"],
  issue: async () => ({ credentials: { retirementRequester: { jwt: "a.b.c", exp: 200 } } }),
}), /identities must be distinct/);
await cell("retire returns only the one-shot requester and echoes the terminal coordinates", async () => {
  const material = await issueRemoteManagerAuthority({
    request: retireRequest, owner: retirementTarget.owner, scope: ["supervise"], now: () => 10,
    issue: async ({ owner, actors, request: parsed }) => {
      assert.equal(owner, retirementTarget.owner);
      assert.equal(actors.serve, `manager_serve_${instanceId}`);
      assert.deepEqual(parsed.retirement, retirement);
      return { credentials: { retirementRequester: { jwt: "a.b.c", exp: 200 } } };
    },
  });
  assert.deepEqual(Object.keys(material.credentials), ["retirementRequester"]);
  assert.deepEqual(material.retirement, retirement);
  assert.equal(material.expiresAt, 200_000);
});
await cell("retirement-requester grants only its server-derived caller and exact target", () => {
  const actors = remoteManagerActors(instanceId);
  const perms = permissionsFor("retirement-requester", "demo", {
    owner: retirementTarget.owner, actor: actors.serve, connId: retirement.id, lifecycleUid,
  }, {
    retirementRequester: {
      owner: retirementTarget.owner, actor: actors.serve, uid: lifecycleUid, target: retirementTarget,
    },
  }) as { pub: { allow: string[] }; sub: { allow: string[] } };
  const rows = [...perms.pub.allow, ...perms.sub.allow];
  assert.equal(rows.some((row) => row.includes(retirementTarget.lifecycleUid)), true);
  assert.equal(rows.some((row) => row === ">" || row.includes("$KV") || row.includes("STREAM.")), false);
  assert.equal(rows.some((row) => row.includes("another-worker")), false);
});
await cell("the closed public mint issues only the typed retirement-requester profile", async () => {
  const actors = remoteManagerActors(instanceId);
  const issued = await mintPublicUserJwt(await createSpaceAuth("demo"), retirement.id, "retirement-requester", {
    principal: { owner: retirementTarget.owner, actor: actors.serve },
    lifecycleUid,
    retirementRequester: {
      owner: retirementTarget.owner, actor: actors.serve, uid: lifecycleUid, target: retirementTarget,
    },
  });
  const payload = JSON.parse(Buffer.from(issued.jwt.split(".")[1]!, "base64url").toString("utf8")) as {
    nats: { pub: { allow: string[] }; sub: { allow: string[] } };
  };
  const rows = [...payload.nats.pub.allow, ...payload.nats.sub.allow];
  assert.equal(rows.some((row) => row.includes(retirementTarget.lifecycleUid)), true);
  assert.equal(rows.some((row) => row === ">" || row.includes("$KV") || row.includes("STREAM.")), false);
  assert.equal(issued.exp > Math.floor(Date.now() / 1000), true);
});
const serveActor = remoteManagerActors(instanceId).serve;
const currentGate = { state: "open" as const, principal: `${retirementTarget.owner}.${serveActor}`, processEpoch: retirement.serveEpoch };
await cell("current server-derived manager gate authorizes retirement requester issuance", () => {
  authorizeRemoteManagerRetirement({ owner: retirementTarget.owner, instanceId, targetOwner: retirementTarget.owner, serveEpoch: retirement.serveEpoch, gate: currentGate });
});
await rejects("a foreign target owner is refused", () => authorizeRemoteManagerRetirement({
  owner: retirementTarget.owner, instanceId, targetOwner: "u_bbbbbbbbbbbbbbbbbbbbbbbbbb", serveEpoch: retirement.serveEpoch, gate: currentGate,
}), /authenticated owner/);
await rejects("an absent manager gate is refused", () => authorizeRemoteManagerRetirement({
  owner: retirementTarget.owner, instanceId, targetOwner: retirementTarget.owner, serveEpoch: retirement.serveEpoch, gate: null,
}), /no current open manager gate/);
await rejects("a retired manager gate is refused", () => authorizeRemoteManagerRetirement({
  owner: retirementTarget.owner, instanceId, targetOwner: retirementTarget.owner, serveEpoch: retirement.serveEpoch, gate: { ...currentGate, state: "retired" },
}), /no current open manager gate/);
await rejects("a frozen manager gate is refused", () => authorizeRemoteManagerRetirement({
  owner: retirementTarget.owner, instanceId, targetOwner: retirementTarget.owner, serveEpoch: retirement.serveEpoch, gate: { ...currentGate, state: "frozen" },
}), /no current open manager gate/);
await rejects("a foreign-principal manager gate is refused", () => authorizeRemoteManagerRetirement({
  owner: retirementTarget.owner, instanceId, targetOwner: retirementTarget.owner, serveEpoch: retirement.serveEpoch, gate: { ...currentGate, principal: `${retirementTarget.owner}.manager_serve_foreign` },
}), /not serve principal/);
await rejects("a stale manager serve epoch is refused", () => authorizeRemoteManagerRetirement({
  owner: retirementTarget.owner, instanceId, targetOwner: retirementTarget.owner, serveEpoch: retirement.serveEpoch - 1, gate: currentGate,
}), /serve epoch .* is stale/);
await cell("supervise authority carries no admin messaging god-view", () => {
  const perms = permissionsFor("remote-manager", "demo", {
    owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: `manager_${instanceId}`, connId: newIdentity().id, lifecycleUid,
  }, { remoteManager: { instanceId, owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: `manager_${instanceId}` } }) as { pub: { allow: string[] }; sub: { allow: string[] } };
  const all = [...perms.pub.allow, ...perms.sub.allow];
  assert.equal(all.some((row) => row.includes(".inst.>") || row.includes(".svc.>") || row.includes(".chat.>")), false);
});
await cell("supervise authority has no arbitrary stream/KV/static mint surface", () => {
  const perms = permissionsFor("remote-manager", "demo", {
    owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: `manager_${instanceId}`, connId: newIdentity().id, lifecycleUid,
  }, { remoteManager: { instanceId, owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: `manager_${instanceId}` } }) as { pub: { allow: string[] }; sub: { allow: string[] } };
  const all = [...perms.pub.allow, ...perms.sub.allow];
  assert.equal(all.some((row) => row.includes("STREAM.CREATE") || row.includes("STREAM.DELETE") || row.includes("$KV.>")), false);
  assert.equal(all.every((row) => !row.includes("epgate.manager.") || row.includes(instanceId)), true);
});
await cell("neither remote manager credential carries records consumer authority", () => {
  const actors = remoteManagerActors(instanceId);
  const rows = (actor: string) => (permissionsFor("remote-manager", "demo", {
    owner: retirementTarget.owner, actor, connId: newIdentity().id, lifecycleUid,
  }, { remoteManager: { instanceId, owner: retirementTarget.owner, actor } }) as { pub: { allow: string[] } }).pub.allow;
  const executor = rows(actors.executor);
  const supervisor = rows(actors.supervisor);
  const expected = ["CREATE", "INFO", "DELETE"].map((verb) => `$JS.API.CONSUMER.${verb}.KV_cotal_records_demo.>`);
  assert.equal(expected.every((row) => !executor.includes(row)), true);
  assert.equal(expected.every((row) => !supervisor.includes(row)), true);
  assert.equal(executor.some((row) => row.includes("CONSUMER.MSG.NEXT") || row.includes("$JS.ACK")), false);
});
await cell("host issuer grant has no signer or generic profile endpoint", () => {
  const grants = remoteManagerIssuerGrants("demo", newIdentity().id);
  assert.equal(grants.publish.some((row) => row === ">" || row === "$JS.>" || row === "$KV.>"), false);
});
await cell("host issuer alone owns the manager endpoint gate and credential write families", () => {
  const grants = remoteManagerIssuerGrants("demo", newIdentity().id).publish;
  assert.equal(grants.includes("$KV.cotal_auth_demo.epgate.manager.>"), true);
  assert.equal(grants.includes("$KV.cotal_auth_demo.epcred.manager.>"), true);
  assert.equal(grants.some((row) => row.includes("epgate.") && !row.includes("epgate.manager.")), false);
  assert.equal(grants.some((row) => row.includes("epcred.") && !row.includes("epcred.manager.")), false);
  const participant = permissionsFor("remote-manager", "demo", {
    owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: `manager_${instanceId}`, connId: newIdentity().id, lifecycleUid,
  }, { remoteManager: { instanceId, owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", actor: `manager_${instanceId}` } }) as { pub: { allow: string[] } };
  const participantRows = participant.pub.allow.filter((row) => row.includes("epgate.") || row.includes("epcred."));
  assert.equal(participantRows.length > 0, true);
  assert.equal(participantRows.every((row) => row.includes(`.manager.${instanceId}`) && !row.endsWith(".manager.>")), true);
});
await cell("manager actors are fixed by the server-selected instance coordinate", () => {
  assert.deepEqual(remoteManagerActors(instanceId), {
    supervisor: `manager_${instanceId}`,
    executor: `manager_exec_${instanceId}`,
    serve: `manager_serve_${instanceId}`,
    goalWriter: `manager_goal_${instanceId}`,
    sessionLedger: `manager_session_${instanceId}`,
  });
});

const expectedRequiredByOperation: Record<(typeof REMOTE_MANAGER_AUTHORITY_OPERATIONS)[number], readonly (keyof RemoteManagerAuthorityMaterial["credentials"])[]> = {
  prepare: ["supervisor", "executor"],
  activate: ["serve", "goalWriter", "sessionLedger"],
  renew: ["supervisor", "executor"],
  session: ["sessionServing"],
  retire: ["retirementRequester"],
  keepPresence: ["presenceKeeper"],
  renewStandingBundle: REMOTE_MANAGER_IDENTITY_NAMES,
  renewRunDriver: ["runDriver", "runMediator"],
  transferReader: ["transferReader"],
};
const operationRequests: Record<(typeof REMOTE_MANAGER_AUTHORITY_OPERATIONS)[number], RemoteManagerAuthorityRequest> = {
  prepare: request,
  activate: { ...request, operation: "activate", registrationProof, contractArtifacts: [{ name: "c1" }] },
  renew: { ...request, operation: "renew", registrationProof },
  session: { ...request, operation: "session", registrationProof, session: { id: newIdentity().id, endpoint: "manager", sessionId: "sess-1", epoch: 0, exp: 300 } },
  retire: retireRequest,
  keepPresence: { ...request, operation: "keepPresence", registrationProof, serveEpoch: 0,
    keeper: { id: newIdentity().id, target: retirementTarget } },
  renewStandingBundle: renewWithProof,
  renewRunDriver: runWithProof,
  transferReader: { ...request, operation: "transferReader", registrationProof, transferReader: { id: newIdentity().id } },
};

async function checkIssuanceGateDispatch(dir: string): Promise<void> {
  const { space, actor } = request;
  const principal = remoteManagerServePrincipal(owner, instanceId);
  grantActor(dir, { owner, actor, scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
  const auth = await createSpaceAuth(space);
  const dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
  const rows = new Map<string, { operation: "PUT"; revision: number; value: Uint8Array }>();
  let gateReadError: Error | undefined;
  const kv = {
    get: async (key: string) => {
      if (gateReadError) throw gateReadError;
      return rows.get(key) ?? null;
    },
    put: async (key: string, value: Uint8Array, { previousSeq }: { previousSeq: number }) => {
      assert.equal(previousSeq, 0);
      assert.equal(rows.has(key), false);
      rows.set(key, { operation: "PUT", revision: 1, value });
      return 1;
    },
  } as ManagerIssuanceDeps["authKv"];
  const managerIssuanceGate = (instanceId: string) => serveIssuanceGateKv(kv, space, { endpoint: "manager", instanceId });
  const observeManagerGate = async (id: string) => managerIssuanceGate(id).observe();
  const unreachable = () => { throw new Error("unexpected authority dependency"); };
  let canSign = true;
  const { issueManagerServiceAuthority } = managerIssuanceAuthority({
    server: "", space, dataAccount, log: unreachable, standingTtl: 600, remoteIssuer: {} as never, scanner: {} as never,
    authKv: kv, managerIssuanceGate, observeManagerGate, observeLegacyManagerGate: observeManagerGate,
    registeredManagerCluster: unreachable, refuseIfFenced: () => {}, issuerAuth: () => {
      assert.equal(canSign, true, "refused requests must not reach signing");
      return auth;
    },
    composedSourceIsLive: unreachable, onConnection: undefined,
  });
  const dispatchCtx = {
    space, dir, secrets: workspaceSecretStore(dir), managerServiceAuthority: issueManagerServiceAuthority,
    maintainRemoteManager: unreachable, validateRetainedAgent: unreachable, enrollManagedAgent: unreachable,
    prepareManagedAgentRetirement: unreachable, scanManagerGoalIndex: unreachable, authorizeManagerAdmin: unreachable,
    authorizeManagerParticipation: undefined, admitManagerRun: unreachable, submitManagerRun: undefined,
    issueManagerRunAttempt: unreachable, revokeManagerRun: undefined, cancelManagerRun: undefined,
  };
  const call = (candidate: RemoteManagerAuthorityRequest) =>
    dispatchManagerAuthorityRequest(dispatchCtx, owner, { request: candidate }) as Promise<RemoteManagerAuthorityMaterial>;
  const key = epgateKey("manager", instanceId);
  await cell("first prepare still provisions an absent gate and issues the standing pair", async () => {
    assert.equal(await observeManagerGate(instanceId), null);
    assert.deepEqual(Object.keys((await call(request)).credentials), ["supervisor", "executor"]);
    assert.equal((await observeManagerGate(instanceId))?.principal, principal);
  });

  const coords = { processEpoch: retirement.serveEpoch, registrationRevision: 3 };
  const putGate = (principal: string, state: EpGateState["state"] = "open") => rows.set(key, {
    operation: "PUT", revision: 3,
    value: new TextEncoder().encode(JSON.stringify({
      state, principal, generation: 1, nameAuthorityRevision: 1, ...coords,
      ...(state === "open" ? {} : { op: { opId: mintLifecycleUid(), kind: state === "frozen" ? "registration" : "retirement" } }),
    })),
  });
  putGate(principal);
  const lifecycleProof = remoteManagerRegistrationProof(owner, { space, instanceId, lifecycleUid, identities });
  const calls = {
    renew: { ...operationRequests.renew, registrationProof: remoteManagerCurrentRegistrationProof(dataAccount.signingSeed, owner, request, coords) },
    retire: { ...retireRequest, registrationProof: lifecycleProof },
    transferReader: { ...operationRequests.transferReader, registrationProof: lifecycleProof },
    session: { ...operationRequests.session, registrationProof: lifecycleProof,
      session: { ...operationRequests.session.session!, exp: Math.floor(Date.now() / 1000) + 60 } },
  };
  for (const [operation, candidate] of Object.entries(calls)) {
    await cell(`${operation} issues only the expected credentials to the registered holder`, async () => {
      assert.deepEqual(Object.keys((await call(candidate)).credentials), expectedRequiredByOperation[candidate.operation]);
    });
  }

  // Only the stored binding changes. The broker-free fixture disables signing for all refusal cells.
  putGate(remoteManagerServePrincipal("u_bbbbbbbbbbbbbbbbbbbbbbbbbb", instanceId));
  canSign = false;
  for (const [operation, candidate] of Object.entries(calls)) {
    await cell(`${operation} refuses a caller who does not hold the gate with permission-denied`, async () => {
      await assert.rejects(() => call(candidate), (error) =>
        error instanceof EpEnvelopeError && error.code === "permission-denied" && /not serve principal/.test(error.message));
    });
  }

  const auxiliary = ["transferReader", "session"] as const;
  for (const state of ["absent", "retired", "frozen"] as const) {
    if (state === "absent") rows.delete(key);
    else putGate(principal, state);
    for (const operation of auxiliary) {
      await cell(`${operation} returns failed-precondition when the gate is ${state}`, async () => {
        await assert.rejects(() => call(calls[operation]), (error) =>
          error instanceof EpEnvelopeError && error.code === "failed-precondition" && /no current open manager gate/.test(error.message));
      });
    }
  }

  putGate(principal);
  const readFailure = new Error("fixture gate read timed out");
  gateReadError = readFailure;
  for (const operation of auxiliary) {
    await cell(`${operation} propagates a gate read timeout without issuing credentials`, async () => {
      await assert.rejects(() => call(calls[operation]), (error) => error === readFailure);
    });
  }
}

const dispatchDir = mkdtempSync(join(tmpdir(), "manager-issuance-gate-"));
try { await checkIssuanceGateDispatch(dispatchDir); }
finally { rmSync(dispatchDir, { recursive: true, force: true }); }

await cell("every operation in REMOTE_MANAGER_AUTHORITY_OPERATIONS requires its exact credential family and refuses each omitted credential", async () => {
  const credsFor = (names: readonly (keyof RemoteManagerAuthorityMaterial["credentials"])[]) =>
    Object.fromEntries(names.map((name, idx) => [name, { jwt: "a.b.c", exp: 200 + idx }])) as RemoteManagerAuthorityMaterial["credentials"];
  for (const op of REMOTE_MANAGER_AUTHORITY_OPERATIONS) {
    const required = expectedRequiredByOperation[op];
    for (const omitted of required) {
      let err: unknown;
      try {
        await issueRemoteManagerAuthority({
          request: operationRequests[op],
          owner: renewalOwner,
          scope: ["supervise"],
          authorizeRenewal: async () => {},
          issue: async () => ({ credentials: credsFor(required.filter((name) => name !== omitted)) }),
        });
      } catch (e) {
        err = e;
      }
      assert.ok(err instanceof EpEnvelopeError, `expected EpEnvelopeError when ${op} omits ${omitted}`);
      assert.equal(err.code, "internal");
      assert.equal(err.message, `manager-service ${op} did not issue required credential ${omitted}`);
    }
    const material = await issueRemoteManagerAuthority({
      request: operationRequests[op],
      owner: renewalOwner,
      scope: ["supervise"],
      authorizeRenewal: async () => {},
      issue: async () => ({ credentials: credsFor(required) }),
    });
    assert.equal(material.operation, op);
    assert.deepEqual(Object.keys(material.credentials), [...required]);
  }
  await assert.rejects(
    issueRemoteManagerAuthority({
      request: runWithProof,
      owner: renewalOwner,
      scope: ["supervise"],
      authorizeRenewal: async () => {},
      issue: async () => ({ credentials: credsFor(["runDriver", "runMediator", "sessionServing"]) }),
    }),
    (err: unknown) => err instanceof EpEnvelopeError && err.code === "internal" &&
      err.message === "manager-service renewRunDriver returned credentials outside its closed profile set",
  );
});
await cell("issueRemoteManagerAuthority maps each operation through a frozen CREDENTIALS record with no default fallback", () => {
  const built = readFileSync(new URL("../dist/manager-authority.js", import.meta.url), "utf8");
  const tableMatch = /const CREDENTIALS = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(built);
  assert.ok(tableMatch, "expected frozen CREDENTIALS table in built manager-authority.js");
  const fnStart = built.indexOf("export async function issueRemoteManagerAuthority(");
  const fnEnd = built.indexOf("\n}\n", fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const fnBody = built.slice(fnStart, fnEnd);
  assert.equal(fnBody.includes("const required = CREDENTIALS[r.operation].required;"), true);
  assert.equal(fnBody.includes(": REMOTE_MANAGER_IDENTITY_NAMES"), false);
  const evaluate = new Function(
    "REMOTE_MANAGER_IDENTITY_NAMES",
    `${tableMatch[0]}\nreturn CREDENTIALS;`,
  ) as (names: readonly string[]) => Record<string, { readonly required: readonly string[]; readonly closed?: true } | undefined>;
  const table = evaluate(REMOTE_MANAGER_IDENTITY_NAMES);
  assert.equal(Object.isFrozen(table), true);
  assert.deepEqual(Object.keys(table), [...REMOTE_MANAGER_AUTHORITY_OPERATIONS]);
  for (const op of REMOTE_MANAGER_AUTHORITY_OPERATIONS) {
    const row = table[op];
    assert.ok(row);
    assert.equal(Object.isFrozen(row), true);
    assert.equal(Object.isFrozen(row.required), true);
    assert.deepEqual(row.required, expectedRequiredByOperation[op]);
    assert.equal(row.closed, op === "renewStandingBundle" || op === "renewRunDriver" ? true : undefined);
  }
  for (const unmapped of ["probeOp", "renewal", "activateX"]) {
    assert.equal(table[unmapped], undefined);
  }
});

console.log(`\nmanager-service-authority: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
