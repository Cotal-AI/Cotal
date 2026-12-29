import assert from "node:assert/strict";
import { epRequestSubject } from "../src/endpoint-subjects.js";
import { parseRemoteManagerCapabilityAuthorizationRequest, parseRemoteManagerCapabilityAuthorizationResult } from "../src/remote-manager-capability-authorization.js";
import type { RemoteManagerCapabilityAuthorizationRequest } from "../src/remote-manager-capability-authorization.js";

const uid = (letter: string) => letter.repeat(26);
const owner = `u_${uid("a")}`;
const identity = { id: `U${"A".repeat(55)}` };
const served = (space: string, instanceId: string, actor = "worker") => epRequestSubject(space, {
  route: { mode: "inst", instanceId }, endpoint: "manager", command: "spawn",
  caller: { owner, actor, uid: uid("c") }, nonce: uid("n"),
});
const request: RemoteManagerCapabilityAuthorizationRequest = {
  v: 1, kind: "manager-capability-authorization", space: "demo", actor: "cli",
  instanceId: uid("i"), managerLifecycleUid: uid("m"), requestId: uid("r"), serveEpoch: 0,
  registrationProof: `sha256:${"0".repeat(64)}`, accountPublicKey: `A${"A".repeat(55)}`,
  identities: { supervisor: identity, executor: identity, serve: identity, goalWriter: identity, sessionLedger: identity },
  subject: served("demo", uid("i")),
};

assert.deepEqual(parseRemoteManagerCapabilityAuthorizationRequest(request), request);
for (const change of [
  { v: 2 }, { kind: "manager-admin-authorization" }, { caller: {} }, { accountPublicKey: identity.id },
  { serveEpoch: -1 }, { space: "other" }, { instanceId: uid("j") }, { subject: "cotal.demo.chat.foobar" },
  { identities: { ...request.identities, serve: { ...identity, extra: true } } },
]) assert.throws(() => parseRemoteManagerCapabilityAuthorizationRequest({ ...request, ...change }));

for (const decision of [
  { decision: "allowed", admin: false }, { decision: "allowed" }, { decision: "denied" },
  { decision: "outside-managed-scope", authority: "run-driver" },
  { decision: "outside-managed-scope", authority: "operator-instrument" },
]) {
  const result = { ...request, owner, ...decision };
  assert.deepEqual(parseRemoteManagerCapabilityAuthorizationResult(result, request, owner), result);
}
for (const change of [
  { v: 2 }, { kind: "manager-admin-authorization" }, { scope: [] }, { owner: `u_${uid("b")}` },
  { actor: "web" }, { space: "other" }, { requestId: uid("s") }, { instanceId: uid("j") },
  { managerLifecycleUid: uid("q") }, { serveEpoch: 1 }, { accountPublicKey: `A${"B".repeat(55)}` },
  { identities: { ...request.identities, serve: { id: `U${"B".repeat(55)}` } } },
  { subject: served("demo", request.instanceId, "other") }, { decision: "maybe" },
  { decision: "outside-managed-scope" }, { decision: "outside-managed-scope", authority: "anything" },
  { decision: "denied", admin: true }, { decision: "allowed", authority: "run-driver" },
]) assert.throws(() => parseRemoteManagerCapabilityAuthorizationResult({ ...request, owner, decision: "allowed", ...change }, request, owner),
  { code: "unavailable", outcome: "not-executed" });

console.log("manager capability authorization: closed request and result cells passed");
