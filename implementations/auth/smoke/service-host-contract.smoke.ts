import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { contractDigest, createSpaceAuth } from "@cotal-ai/core";
import { serviceHostGranterFor } from "../src/service-endpoint-authority.js";
import { parseServiceHostRequest, type ServiceHostInputs } from "../src/service-host-contract.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const owner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const principal = { owner, actor: "cli", lifecycleUid: "p".repeat(32) };
const service = { endpoint: "org.example.orders", instanceId: "i".repeat(32) };
const digest = contractDigest({ approved: true });
const accountPublicKey = (await createSpaceAuth("name-contract")).account.pub;
const cases: ServiceHostInputs = {
  "proposal-read": { proposalId: "a".repeat(64) },
  "proposal-list": { owner, cursor: null, limit: 10 },
  "instance-read": service,
  "instance-list": { owner: null, cursor: null, limit: 10 },
  "operation-read": { operationId: "b".repeat(32) },
  "name-read": { endpoint: service.endpoint },
  "decide": { proposalId: "a".repeat(64), expectedProposalRevision: 1, expectedNameRevision: 1, decision: "approve", callerCeiling: [] },
  "name-bind": { endpoint: service.endpoint, owner, expectedRevision: 0, claimReference: "verified-domain-claim" },
  "name-claim-scope": { endpoint: service.endpoint, binding: { revision: 1, requestId: "d".repeat(32) }, claimReference: "verified-domain-claim", scope: "space" },
  "name-release": { accountPublicKey, space: "name-contract", endpoint: service.endpoint, owner },
  "revoke": { ...service, expectedAssignmentDigest: digest, cause: "owner-request" },
  "caller-policy-read": { grantee: principal, service },
  "caller-policy-list": { owner, cursor: null, limit: 10, service: null },
  "caller-grant": { grantee: principal, service: { ...service, approvalDigest: digest }, capabilities: [], expectedPolicyRevision: 0 },
  "caller-revoke": { grantee: principal, grantId: "c".repeat(32), expectedPolicyRevision: 1 },
  "quarantine-restored": { restoreId: "d".repeat(32) },
  "admission-open": { restoreId: "d".repeat(32), expectedQuarantineRevision: 2 },
};
const operatorOps = new Set(["name-bind", "name-claim-scope", "quarantine-restored", "admission-open"]);
const requests = Object.entries(cases).map(([operation, input]) => ({
  v: 1, kind: "service-endpoint-host", requestId: "f".repeat(32), operation, input,
  granter: operatorOps.has(operation) ? { kind: "operator", auditId: "fixture" } : { kind: "owner", owner },
}));
for (const request of requests) {
  const parsed = parseServiceHostRequest(request);
  assert.deepEqual(parsed, request);
  assert.notEqual(parsed.input, request.input);
  assert.throws(() => parseServiceHostRequest({ ...request, accountPublicKey: "caller-selected" }));
  assert.throws(() => parseServiceHostRequest({ ...request, input: { ...request.input, permissions: {} } }));
}
const approve = requests.find((r) => r.operation === "decide")!;
assert.throws(() => parseServiceHostRequest({ ...approve, granter: { kind: "operator", auditId: "fixture" } }), /owner consent/);
for (const operation of ["name-transfer", "issue-native-jwt"])
  assert.throws(() => parseServiceHostRequest({ ...approve, operation }), /unsupported operation/);
const release = requests.find((r) => r.operation === "name-release")!;
const scope = requests.find((r) => r.operation === "name-claim-scope")!;
const verified = { owner, subject: "fixture-person" };
assert.deepEqual(serviceHostGranterFor(release, verified, false), { kind: "owner", owner });
assert.deepEqual(serviceHostGranterFor(release, verified, true), { kind: "owner", owner });
assert.equal(serviceHostGranterFor(scope, verified, false), undefined);
assert.equal(serviceHostGranterFor(scope, verified, true)?.kind, "operator");
assert.throws(() => parseServiceHostRequest({ ...release, granter: { kind: "operator", auditId: "fixture" } }), /personal owner/);
assert.throws(() => parseServiceHostRequest({ ...approve, requestId: "short" }), /32 lowercase hex/);
assert.throws(() => parseServiceHostRequest(Object.assign(Object.create({}), approve)), /plain object/);
const list = requests.find((r) => r.operation === "proposal-list")!;
assert.throws(() => parseServiceHostRequest({ ...list, input: { ...list.input, limit: 51 } }), /between 1 and 50/);
console.log(`service-host-contract: ${requests.length} operation shapes and closed-field checks passed (structural only)`);
emitSentinel({ passed: counted.cells(), failed: 0 });
