/** Participant-side construction and result-binding cells for remote retained validation. */
import assert from "node:assert/strict";
import { EpEnvelopeError, mintLifecycleUid, newIdentity, runDriverCaller, type RemoteRetainedAgentRefusalResult, type RemoteRetainedAgentValidationResult } from "@cotal-ai/core";
import { enrolledStarter, sameStarter } from "../src/recorded-starter.js";
import { retainedRetry } from "../src/released-adoption-retry.js";
import {
  currentRegistrationProof,
  remoteRetainedAgentValidationRequest,
  retainedAgentAuthority,
  retainedAgentValidationAnswer,
  RetainedAgentRefusalError,
} from "../src/remote-authority.js";

let pass = 0;
let fail = 0;
async function cell(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.log(`  ✗ FAIL: ${name}`, error); }
}
async function rejects(name: string, fn: () => unknown, pattern: RegExp) {
  await cell(name, () => {
    let error: unknown;
    try { fn(); } catch (caught) { error = caught; }
    assert.ok(error instanceof Error, "expected refusal");
    assert.match(error.message, pattern);
  });
}

const owner = `u_${"a".repeat(26)}`;
const state = {
  v: 1 as const,
  space: "demo",
  instanceId: mintLifecycleUid(),
  lifecycleUid: mintLifecycleUid(),
  identities: {
    supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(),
    goalWriter: newIdentity(), sessionLedger: newIdentity(),
  },
};
const target = { owner, actor: "worker", lifecycleUid: mintLifecycleUid() };
const request = remoteRetainedAgentValidationRequest(
  state,
  "cli",
  `sha256:${"a".repeat(64)}`,
  9,
  target,
  "actor-secret",
  "sentinel-secret",
);
const authority = {
  ...target,
  scope: ["role:worker"],
  allowSubscribe: ["general"],
  allowPublish: ["general"],
  role: "worker",
  parent: `${owner}.cli`,
};
const result: RemoteRetainedAgentValidationResult = {
  v: 1,
  kind: "manager-retained-agent-validation",
  space: request.space,
  owner,
  actor: request.actor,
  instanceId: request.instanceId,
  managerLifecycleUid: request.managerLifecycleUid,
  requestId: request.requestId,
  registrationProof: request.registrationProof,
  serveEpoch: request.serveEpoch,
  target,
  authority,
};

await cell("activation receipt supplies the host-authenticated current proof", () => {
  assert.equal(currentRegistrationProof({ nextRegistrationProof: request.registrationProof, registrationProof: `sha256:${"b".repeat(64)}` } as never), request.registrationProof);
});
await rejects("the caller-computable activation proof cannot substitute for the host proof", () =>
  currentRegistrationProof({ nextRegistrationProof: request.registrationProof, registrationProof: request.registrationProof } as never), /caller-computable activation proof/);
await rejects("a missing host proof is refused without fallback", () => currentRegistrationProof({} as never), /no host-authenticated current registration proof/);
await rejects("a malformed host proof is refused without fallback", () => currentRegistrationProof({ nextRegistrationProof: "not-a-proof" } as never), /no host-authenticated current registration proof/);

await cell("request carries exact manager, epoch, target, and existing secret material", () => {
  assert.equal(request.instanceId, state.instanceId);
  assert.equal(request.managerLifecycleUid, state.lifecycleUid);
  assert.equal(request.serveEpoch, 9);
  assert.deepEqual(request.target, target);
  assert.equal(request.actorToken, "actor-secret");
  assert.equal(request.sentinelCreds, "sentinel-secret");
  assert.deepEqual(request.identities, Object.fromEntries(Object.entries(state.identities).map(([name, identity]) => [name, { id: identity.id }])));
});
await cell("omitted root expiry stays omitted in the retained authority", () =>
  assert.deepEqual(retainedAgentAuthority(result, request), authority));
const expiryRequest = { ...request, includeRootExpiresAt: true };
await cell("a valid root expiry is preserved in the retained authority", () => {
  const withExpiry = { ...authority, rootExpiresAt: 1_700_000_000_000 };
  assert.deepEqual(retainedAgentAuthority({ ...result, authority: withExpiry }, expiryRequest), withExpiry);
});
await rejects("an unsolicited expiry is refused", () =>
  retainedAgentAuthority({ ...result, authority: { ...authority, rootExpiresAt: 1_700_000_000_000 } }, request), /not requested/);
for (const rootExpiresAt of [null, "1700000000000", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  await rejects(`retained authority refuses root expiry ${JSON.stringify(rootExpiresAt)}`, () =>
    retainedAgentAuthority({ ...result, authority: { ...authority, rootExpiresAt } } as never, expiryRequest), /positive safe integer/);
}
await rejects("a different request id is refused", () => retainedAgentAuthority({ ...result, requestId: `req${mintLifecycleUid()}` }, request), /different lifecycle or target/);
await rejects("a stale serve epoch is refused", () => retainedAgentAuthority({ ...result, serveEpoch: 8 }, request), /different lifecycle or target/);
await rejects("a different target is refused", () => retainedAgentAuthority({ ...result, target: { ...target, actor: "other" } }, request), /different lifecycle or target/);
await rejects("a replacement authority is refused", () => retainedAgentAuthority({ ...result, authority: { ...authority, actor: "other" } }, request), /invalid or replacement authority/);
await rejects("a missing authority is refused", () => retainedAgentAuthority({ ...result, authority: undefined as never }, request), /invalid or replacement authority/);
await rejects("unknown result fields are refused", () => retainedAgentAuthority({ ...result, actorToken: "leak" } as never, request), /non-closed result/);
await rejects("unknown authority fields are refused", () => retainedAgentAuthority({ ...result, authority: { ...authority, credential: "leak" } } as never, request), /invalid or replacement authority/);
await rejects("non-string authority entries are refused", () => retainedAgentAuthority({ ...result, authority: { ...authority, scope: ["role:worker", 7] } } as never, request), /invalid or replacement authority/);

const refusalBase: RemoteRetainedAgentRefusalResult = {
  v: 1,
  kind: "manager-retained-agent-refusal",
  space: request.space,
  owner,
  actor: request.actor,
  instanceId: request.instanceId,
  managerLifecycleUid: request.managerLifecycleUid,
  requestId: request.requestId,
  registrationProof: request.registrationProof,
  serveEpoch: request.serveEpoch,
  target,
  reason: "retired",
};
for (const reason of ["revoked", "retired", "superseded", "unknown-lifecycle"] as const) {
  await cell(`typed refusal ${reason} binds coordinates and throws RetainedAgentRefusalError`, () => {
    const refusal: RemoteRetainedAgentRefusalResult = { ...refusalBase, reason };
    const answer = retainedAgentValidationAnswer(refusal, request);
    assert.equal(answer.ok, false);
    if (answer.ok) return;
    assert.deepEqual(answer.refusal, refusal);
    assert.throws(
      () => retainedAgentAuthority(refusal, request),
      (e: unknown) => e instanceof RetainedAgentRefusalError && e.reason === reason && e.lifecycleUid === target.lifecycleUid && e.seat === `${owner}.${target.actor}`,
    );
  });
}
await rejects("typed refusal rejects an unknown reason", () => retainedAgentValidationAnswer({ ...refusalBase, reason: "bogus" } as never, request), /invalid refusal reason/);
await rejects("typed refusal rejects a different request id", () => retainedAgentValidationAnswer({ ...refusalBase, requestId: `req${mintLifecycleUid()}` }, request), /different lifecycle or target/);
await rejects("typed refusal rejects a foreign owner", () => retainedAgentValidationAnswer({ ...refusalBase, owner: `u_${"b".repeat(26)}` }, request), /different lifecycle or target/);
await rejects("typed refusal rejects unknown fields", () => retainedAgentValidationAnswer({ ...refusalBase, actorToken: "leak" } as never, request), /non-closed result/);

await cell("confirmed expiry uses the refusal retry schedule", () => {
  for (const [outcome, answer] of [["not-executed", "refused"], ["unknown", "retry"]] as const) {
    const cause = new EpEnvelopeError("expired", "the retained grant expired", undefined, outcome);
    assert.equal(retainedRetry(new Error("retained validation failed", { cause }), state.space), answer);
  }
});

const person = { owner, actor: "alice", uid: mintLifecycleUid() };
const run = runDriverCaller("run-1", owner), runKey = `${owner}.${run.actor}`;
const signIn = { owner, signInActor: "desk" };
await cell("the recorded starter is the one the service stores: who started the run, the caller, or the Manager's own sign-in", () => {
  assert.equal(enrolledStarter(signIn, { caller: run, runStarter: person }), `${owner}.alice`);
  assert.equal(enrolledStarter(signIn, { caller: person }), `${owner}.alice`);
  assert.equal(enrolledStarter(signIn, undefined), `${owner}.desk`);
  assert.equal(enrolledStarter({ owner }, undefined), undefined);
});
await cell("a record that names the run, or no starter, matches only under a hosted authority and within the owner", () => {
  const stranger = `u_${"b".repeat(26)}`, otherRun = `${owner}.${runDriverCaller("run-2", owner).actor}`;
  for (const [recorded, current, manager, same] of [
    [`${owner}.alice`, `${owner}.alice`, signIn, true],
    [undefined, undefined, undefined, true],
    [runKey, `${owner}.alice`, signIn, true],
    [undefined, `${owner}.desk`, signIn, true],
    [`${owner}.bob`, `${owner}.alice`, signIn, false],
    [runKey, `${stranger}.alice`, signIn, false],
    [runKey, otherRun, signIn, false],
    [`${owner}.wf_notarun`, `${owner}.alice`, signIn, false],
    [undefined, `${owner}.alice`, signIn, false],
    [undefined, `${stranger}.desk`, signIn, false],
    [undefined, `${owner}.desk`, { owner }, false],
    [`${owner}.alice`, undefined, signIn, false],
    [runKey, `${owner}.alice`, undefined, false],
    [undefined, `${owner}.desk`, undefined, false],
  ] as const) assert.equal(sameStarter(recorded, current, manager), same, `${recorded} against ${current}`);
});

const expected = 33;
if (pass !== expected || fail !== 0) {
  console.error(`remote retained authority smoke failed: ${pass}/${expected} passed, ${fail} failed`);
  process.exit(1);
}
console.log(`remote retained authority smoke passed: ${pass}/${expected}`);
