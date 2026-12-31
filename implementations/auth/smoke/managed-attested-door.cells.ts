/**
 * Group D through the door: the enrollment commit, driven by posting to stock's own `handleVerifyManagedAgentEnrollment`
 * (service-manager-routes.ts) over a loopback socket in this process. The rig's `door()` wires the handler's context to the plane's
 * own managed-agent members over the deps the rig already builds, with the real dir, handoff store and issuer session. The only
 * stand-in is the rig's observation of the spawn, which is how the base rig runs its attested write cells.
 *
 * Contract the build conforms to: `managedAgentAuthority` answers a member `commitManagedAgentEnrollment(args: AttestedWriteArgs)`
 * that returns the write's own result and throws the write's own refusal, and `ManagedAgentDeps` gains `claimUid`. The context
 * carries that member under the same name, and the door calls it for a body that carries `commit`.
 *
 * At the base the door answers a body with `commit` as 400 `unknown field "commit"`, so every cell here is red on that sentence.
 * The function-level pins for the same behaviour are D2f to D6f and D16f in managed-attested-write.cells.ts.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { commitAcl, compileContractSchema, contractDigest, EpEnvelopeError, eventChannel, managedRetirementOpId, mintLifecycleUid, narrowGrantedReads, openAclRegistry, readAcl, remoteManagerServePrincipal } from "@cotal-ai/core";
import { actorLedgerDir, findManagedActor, grantActor, grantManagedActor, ledgerRowFilename, loadActorLedger, managedActorLedgerDir, narrowAttestedManagedChild, newActorToken, restoreAttestedManagedChannels, revokeActor, StoredGrantChanged, withManagedGrantTransaction } from "../src/ledger.js";
import { captureGrantOccurrence, recordParentAdmission, runParentAdmissionKey } from "../src/managed-parent-admission.js";
import { authorizeChildHandoff, childHandoffWasConsumed } from "../src/managed-child-handoff.js";
import { createPendingChatSessionRow } from "../src/chat-session-row.js";
import { tryReserveUid } from "../src/lifecycle-registry.js";
import {
  INSTANCE, PARENT_ACL, PARENT_SCOPE, afterConsume, inner, must, precondition, recordingKv, refuses, reservationBytes, same, untouched,
  type Cell, type DoorAnswer, type Narrower, type Rig, type Started,
} from "./managed-attested-write.cells.js";

const commitBody = (r: Rig, request: Started["request"], uid: string, narrower?: unknown) =>
  ({ owner: r.owner, request, commit: { lifecycleUid: uid, ...(narrower !== undefined ? { narrower } : {}) } });

/** The state a refusal carries, read from the body. */
const stateOf = (answer: DoorAnswer): Record<string, unknown> | undefined => {
  const state = answer.body.state;
  return state !== null && typeof state === "object" ? state as Record<string, unknown> : undefined;
};

/** The door answered the commit and refused it: any 4xx, but not the base door's 400 for the unknown field. */
const refusedByWrite = (answer: DoorAnswer, status?: number): void =>
  must(answer.status >= 400 && answer.status !== 400 && (status === undefined || answer.status === status), `answered ${answer.status} ${JSON.stringify(answer.body.error)}, not a refusal by the commit${status !== undefined ? ` (${status})` : ""}`);

const answered = (answer: DoorAnswer): void =>
  must(answer.status === 200 && answer.body.committed === true, `answered ${answer.status} ${JSON.stringify(answer.body.error ?? answer.body)}, not a committed 200`);

/** The steps a call reports for itself; `found` reports what the call found in place. */
const callSteps = ["observationTaken", "handoffPrepared", "handoffAdmitted", "handoffReleased", "uidClaimed", "handoffConsumed", "rowWritten", "pinWritten"] as const;

const pinFile = (r: Rig, actor: string): string => join(r.dir, "parent-evidence", `grant.${contractDigest([r.owner, actor]).slice(7)}.json`);

/** What `CommitRefusal` in host.openapi.json says a refused commit's body is: exactly error, code and state, the state being the eight call steps and `found`, each a StepState, and nothing else. */
const STEP_STATES: readonly unknown[] = [true, false, "unknown"];
const keysOf = (value: object): string => Object.keys(value).sort().join(",");
function commitRefusalProblem(body: Record<string, unknown>): string | undefined {
  if (keysOf(body) !== "code,error,state") return `the body carries the keys ${keysOf(body)}, not code,error,state`;
  if (typeof body.error !== "string" || body.error === "" || typeof body.code !== "string") return "error or code is not a string";
  const state = stateOf({ status: 0, body });
  if (state === undefined || keysOf(state) !== [...callSteps, "found"].sort().join(",")) return `state is not the attempt state: ${JSON.stringify(body.state)}`;
  const found = state.found;
  if (found === null || typeof found !== "object" || keysOf(found) !== "handoffConsumed,rowHeld") return `state.found is not { rowHeld, handoffConsumed }: ${JSON.stringify(found)}`;
  const steps: unknown[] = [...callSteps.map(step => state[step]), ...Object.values(found)];
  return steps.every(step => STEP_STATES.includes(step)) ? undefined : `a step is not true, false or "unknown": ${JSON.stringify(state)}`;
}
const matchesCommitRefusal = (...answers: DoorAnswer[]): void => {
  for (const answer of answers) {
    must(commitRefusalProblem(answer.body) === undefined, `${answer.status}: ${commitRefusalProblem(answer.body)}`);
    matchesResponseSchema(answer);
  }
};

/** The node of host.openapi.json at a path of keys, or undefined when any key is absent. */
const openapi: unknown = JSON.parse(readFileSync(new URL("../host.openapi.json", import.meta.url), "utf8"));
const at = (...path: string[]): unknown => path.reduce<unknown>((node, key) => node !== null && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined, openapi);
const VERIFY = "/manager-service-authority/verify-enrollment";
const refOf = (schema: string) => ({ $ref: `#/components/schemas/${schema}` });
const responseSchema = (status: number) => at("paths", VERIFY, "post", "responses", String(status), "content", "application/json", "schema");
const responseValidators = new Map<number, ReturnType<typeof compileContractSchema>>();

function responseValidator(status: number) {
  const cached = responseValidators.get(status);
  if (cached) return cached;
  const schema = responseSchema(status);
  if (schema === null || typeof schema !== "object") throw new Error(`missing response schema for ${status}`);
  const $defs = Object.fromEntries(["Error", "CommitRefusal", "AttemptState", "StepState"].map(name => [name, at("components", "schemas", name)]));
  const root: unknown = JSON.parse(JSON.stringify({ ...schema, $defs }).replaceAll("#/components/schemas/", "#/$defs/"));
  const validate = compileContractSchema({ root });
  responseValidators.set(status, validate);
  return validate;
}

function matchesResponseSchema({ status, body }: DoorAnswer): void {
  const validate = responseValidator(status);
  must(validate(body), `${status}: ${JSON.stringify(validate.errors)} for ${JSON.stringify(body)}`);
}

/** Every step this call took is definite and none was taken: a refusal before anything was claimed, consumed or written. */
const nothingTaken = (answer: DoorAnswer): void => {
  const state = stateOf(answer);
  must(state !== undefined && callSteps.every(step => state[step] === false), JSON.stringify(state));
};

type DoorOverrides = NonNullable<Parameters<Rig["door"]>[1]>;

async function verifyCommittedStart(r: Rig, helper: Started, uid: string): Promise<void> {
  const row = r.rowBytes(helper.actor), pin = readFileSync(pinFile(r, helper.actor), "utf8");
  const reservation = await reservationBytes(r, uid), log: string[] = [];
  let claims = 0;
  const answer = await r.door({ owner: r.owner, request: helper.request }, {
    parentHandoffKv: recordingKv(r.handoffs, log),
    claimUid: async () => { claims++; return "burned"; },
  });
  must(answer.status === 200 && answer.body.attested === true, JSON.stringify(answer));
  must(row === r.rowBytes(helper.actor) && pin === readFileSync(pinFile(r, helper.actor), "utf8"), "verification changed the row or pin");
  must(reservation === await reservationBytes(r, uid) && claims === 0 && log.length === 0, "verification wrote a claim or handoff");
}

async function refuseHeldAlias(r: Rig, helper: Started, uid: string): Promise<DoorAnswer> {
  const log: string[] = [], over = { parentHandoffKv: recordingKv(r.handoffs, log) };
  const verify = await r.door({ owner: r.owner, request: helper.request }, over);
  must(verify.status === 200 && verify.body.attested === false, JSON.stringify(verify));
  const answer = await r.door(commitBody(r, helper.request, uid), over);
  refusedByWrite(answer, 409);
  must(answer.body.code === "conflict", JSON.stringify(answer));
  nothingTaken(answer);
  must(await reservationBytes(r, uid) === undefined && log.length === 0 && !await childHandoffWasConsumed(r.handoffs, r.space, helper.subject), "the held name acquired a claim or a handoff");
  return answer;
}

async function refuseRunStart(r: Rig, s: Started, status: number, code: string, over: DoorOverrides = {}) {
  const uid = mintLifecycleUid();
  const verified = await r.door({ owner: r.owner, request: s.request }, over);
  must(verified.status === status && verified.body.attested !== true, JSON.stringify(verified));
  matchesResponseSchema(verified);
  const result = await r.door(commitBody(r, s.request, uid), over);
  refusedByWrite(result, status);
  matchesCommitRefusal(result);
  must(result.body.code === code, JSON.stringify(result));
  const state = stateOf(result);
  must(state?.uidClaimed === false && state.handoffConsumed === false && state.rowWritten === false && state.pinWritten === false, JSON.stringify(state));
  await untouched(r, s, uid);
  return { verified, result, uid };
}

function rivalRunStart(r: Rig, helper: Started, runId: string): Started {
  const actor = r.name(), secret = newActorToken(), subject = helper.subject;
  const request = { ...r.requestFor(actor, secret.tokenHash, subject), spawn: { served: subject, runId } };
  return { actor, ...secret, subject, request };
}

function runEnrollmentCells(r: Rig): Cell[] {
  return [
    { id: "D20", label: "a run commits two helpers on distinct served subjects; exact verification and replay preserve the row and a start with another secret cannot adopt it", run: async () => {
      const admission = r.admitRun(r.parent()), first = r.startRun(admission), second = r.startRun(admission);
      const parentPin = captureGrantOccurrence(r.dir, admission.caller);
      if (!parentPin) throw new Error("fixture run starter has no pin");
      const log: string[] = [], over = { parentHandoffKv: recordingKv(r.handoffs, log) };
      const rival = rivalRunStart(r, first, admission.runId);
      const firstCheck = await r.door({ owner: r.owner, request: first.request }, over);
      must(firstCheck.status === 200 && firstCheck.body.attested === true && log.length === 0, JSON.stringify(firstCheck));
      await refuseRunStart(r, rival, 403, "permission-denied", over);
      const newToken = newActorToken();
      const requestWithNewToken = { ...first.request, target: { ...first.request.target, tokenHash: newToken.tokenHash } };
      const changedToken = { ...first, ...newToken, request: requestWithNewToken };
      await refuseRunStart(r, changedToken, 403, "permission-denied", over);
      must(log.length === 0, "the second target reached the handoff of the observed subject");
      const occurrences: string[] = [];
      let firstBytes: string | undefined;
      for (const helper of [first, second]) {
        const uid = mintLifecycleUid(), body = commitBody(r, helper.request, uid);
        const answer = await r.door(body, over);
        answered(answer);
        must(answer.body.wrote === true && answer.body.lifecycleUid === uid, JSON.stringify(answer));
        const row = findManagedActor(r.dir, r.owner, helper.actor), edge = row?.originalDelegation;
        if (!row || !edge || edge.occurrence.kind !== "run-admission") throw new Error("no run-admission edge was stored");
        must(edge.occurrence.runId === admission.runId && edge.occurrence.admissionDigest === runParentAdmissionKey(admission), "the edge named a different admission");
        must(edge.parent.lifecycleUid === admission.caller.uid && edge.parent.grantOccurrence === parentPin.grantOccurrence, "the edge named a different starter occurrence");
        must(captureGrantOccurrence(r.dir, { owner: r.owner, actor: helper.actor, uid })?.grantOccurrence === edge.grantOccurrence, "the row pin did not match the edge");
        must(await reservationBytes(r, uid) !== undefined && await childHandoffWasConsumed(r.handoffs, r.space, helper.subject), "the claim or consume is missing");
        occurrences.push(edge.grantOccurrence);
        const bytes = r.rowBytes(helper.actor);
        if (helper === first) firstBytes = bytes;
        await verifyCommittedStart(r, helper, uid);
        const replay = await r.door(body, over);
        answered(replay);
        must(replay.body.wrote === false && replay.body.lifecycleUid === uid, `the exact replay did not answer the held enrollment: ${JSON.stringify({ wrote: replay.body.wrote, lifecycleUid: replay.body.lifecycleUid, uid })}`);
        must(isDeepStrictEqual(replay.body.final, answer.body.final), `the exact replay answered another grant: ${JSON.stringify({ first: answer.body.final, replay: replay.body.final })}`);
        must(r.rowBytes(helper.actor) === bytes, "the exact replay changed the row");
        const otherRun = r.admitRun(r.parent());
        const mismatch = { ...helper.request, spawn: { served: helper.subject, runId: otherRun.runId } };
        const refused = await r.door(commitBody(r, mismatch, uid), over);
        refusedByWrite(refused, 409);
        must(r.rowBytes(helper.actor) === bytes, "the mismatched run replay altered the row");
      }
      must(first.subject !== second.subject && new Set(occurrences).size === 2, "two helpers did not get distinct subjects and grant occurrences");
      must(log.filter(step => step === "consumed").length === 2, "each handoff must be consumed once");
      const collidingStart = r.startRun(admission, { actor: first.actor });
      must(collidingStart.subject !== first.subject, "the fixture reused the first helper's served subject");
      await refuseHeldAlias(r, collidingStart, mintLifecycleUid());
      must(r.rowBytes(first.actor) === firstBytes, "another start of the same run changed the first row");
      const uid = mintLifecycleUid();
      const refused = await r.door(commitBody(r, rival.request, uid), over);
      refusedByWrite(refused, 409);
      must(await reservationBytes(r, uid) === undefined && r.rowBytes(rival.actor) === undefined && r.rowBytes(first.actor) === firstBytes &&
        log.filter(step => step === "consumed").length === 2, "the second target reused the consumed subject or changed the first row");
    } },
    { id: "D21", label: "a run cannot hand on a channel absent from its admission even when the starter currently holds it", run: async () => {
      // Keep the occurrence current so a broken parent link cannot account for the refusal.
      const admission = r.admitRun(r.parent(), { delegation: { scope: PARENT_SCOPE, allowSubscribe: ["general"], allowPublish: ["general"] } });
      const helper = r.startRun(admission);
      const uid = mintLifecycleUid(), log: string[] = [];
      const answer = await r.door(commitBody(r, helper.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      refusedByWrite(answer, 403);
      must(answer.body.code === "permission-denied" && String(answer.body.error).includes("held when the run was admitted"), JSON.stringify(answer));
      must(log.length === 0, "the over-wide request reached the handoff");
      await untouched(r, helper, uid);
      const allowed = await r.door(commitBody(r, helper.request, uid, { allowSubscribe: ["general"], allowPublish: ["general"] }));
      answered(allowed);
      must(allowed.body.wrote === true, JSON.stringify(allowed));
    } },
    { id: "D22", label: "a run writes only the narrower grant and names it in final and in the parent edge", run: async () => {
      const admission = r.admitRun(r.parent()), helper = r.startRun(admission, { target: { capabilities: ["run", "tags"] } });
      const narrower = { capabilities: ["tags"], allowSubscribe: ["general"], allowPublish: [], role: null };
      const answer = await r.door(commitBody(r, helper.request, mintLifecycleUid(), narrower));
      answered(answer);
      const row = findManagedActor(r.dir, r.owner, helper.actor), edge = row?.originalDelegation;
      if (!row || !edge || edge.occurrence.kind !== "run-admission") throw new Error("the narrower did not write a run edge");
      const grant = { scope: ["tags"], allowSubscribe: ["general"], allowPublish: [] };
      must(answer.body.wrote === true && same(answer.body.final, { subscribe: ["general"], allowSubscribe: grant.allowSubscribe, allowPublish: [], scope: ["tags"], eventPayloads: false }), "final differs from the narrower");
      must(row.role === undefined && same({ scope: row.scope, allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish }, grant) && same(edge.ceiling, grant), "the grant or edge widened the narrower");
    } },
    { id: "D23", label: "a different current Manager of the same owner cannot enroll a helper of this run", run: async () => {
      const instanceId = mintLifecycleUid(), admission = r.admitRun(r.parent());
      const helper = r.startRun(admission, { manager: { instanceId, managerLifecycleUid: mintLifecycleUid() } });
      const gate = await r.observeManagerGate(INSTANCE);
      if (!gate) throw new Error("fixture Manager gate is absent");
      const observeManagerGate = async () => ({ ...gate, principal: remoteManagerServePrincipal(r.owner, instanceId) });
      let reads = 0;
      await refuseRunStart(r, helper, 403, "permission-denied", { observeManagerGate, readRunStarterAdmission: async () => { reads++; return admission; } });
      must(reads === 2, "verification and commit must both reach the admission check after validating the other Manager");
    } },
    { id: "D24", label: "a run of another owner cannot supply this Manager's helper", run: async () => {
      const other = grantActor(r.dir, { owner: `u_${"z".repeat(26)}`, actor: r.name(), scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      const admission = r.admitRun(other);
      await refuseRunStart(r, r.startRun(admission), 403, "permission-denied");
      await refuseRunStart(r, r.startRun(admission, { driverOwner: r.owner }), 403, "permission-denied");
    } },
    { id: "D25", label: "issued spawns and runs both refuse names held by ordinary managed, interactive or chat-session rows before claim or consume", run: async () => {
      const parent = r.parent(), admission = r.admitRun(parent);
      for (const kind of ["issued spawn", "run"] as const) {
        const start = async (actor = r.name()) => kind === "issued spawn" ? r.start(parent, { actor }) : r.startRun(admission, { actor });
        const helper = await start(), uid = mintLifecycleUid();
        grantManagedActor(r.dir, { owner: r.owner, actor: helper.actor, lifecycleUid: uid, tokenHash: helper.tokenHash, parent: `${r.owner}.${parent.actor}`,
          scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], custody: { kind: "remote-manager", instanceId: INSTANCE } });
        const before = r.rowBytes(helper.actor);
        await refuseHeldAlias(r, helper, uid);
        must(r.rowBytes(helper.actor) === before && findManagedActor(r.dir, r.owner, helper.actor)?.originalDelegation === undefined, `${kind}: the ordinary row changed or gained an edge`);

        const interactive = r.parent(), sameAlias = await start(interactive.actor), proposal = mintLifecycleUid();
        const path = join(actorLedgerDir(r.dir), ledgerRowFilename(r.owner, interactive.actor));
        const interactiveBefore = readFileSync(path, "utf8");
        const collision = await refuseHeldAlias(r, sameAlias, proposal);
        must(same(stateOf(collision)?.found, { rowHeld: true, handoffConsumed: false }), JSON.stringify(collision));
        must(readFileSync(path, "utf8") === interactiveBefore, `${kind}: the interactive row changed`);
        await untouched(r, sameAlias, proposal);

        const chatActor = `chat_${(kind === "issued spawn" ? "a" : "b").repeat(26)}`;
        const chatAlias = await start(chatActor), chatProposal = mintLifecycleUid(), admittedAt = Date.now();
        const chat = createPendingChatSessionRow(r.dir, {
          owner: r.owner, actor: chatActor, lifecycleUid: mintLifecycleUid(), holderHash: "a".repeat(64),
          scope: [], allowSubscribe: ["general"], allowPublish: [], admittedAt, expiresAt: admittedAt + 60_000, state: "pending",
          parentPin: { actor: "cli", lifecycleUid: mintLifecycleUid(), headRevision: 1, rowDigest: "b".repeat(64) },
        });
        must(chat.created, `${kind}: the fixture did not create its chat row`);
        const chatPath = join(r.dir, "chat-sessions", ledgerRowFilename(r.owner, chatActor));
        const chatBefore = readFileSync(chatPath, "utf8");
        const chatCollision = await refuseHeldAlias(r, chatAlias, chatProposal);
        must(same(stateOf(chatCollision)?.found, { rowHeld: true, handoffConsumed: false }), JSON.stringify(chatCollision));
        must(readFileSync(chatPath, "utf8") === chatBefore, `${kind}: the chat row changed`);
        await untouched(r, chatAlias, chatProposal);
      }
    } },
    { id: "D26", label: "an unavailable admission read and an already-revoked run refuse without an enrollment", run: async () => {
      const admission = r.admitRun(r.parent());
      const helper = r.startRun(admission);
      const { verified, result: unavailable, uid } = await refuseRunStart(r, helper, 503, "unavailable", {
        readRunStarterAdmission: async () => { throw new Error("fixture admission store unavailable"); },
      });
      must(keysOf(verified.body) === "error", JSON.stringify(verified));
      must(unavailable.body.error === `the admission for run ${admission.runId} could not be read (fixture admission store unavailable)`, JSON.stringify(unavailable));
      must(stateOf(unavailable)?.observationTaken === "unknown", JSON.stringify(unavailable));
      await refuseRunStart(r, rivalRunStart(r, helper, admission.runId), 403, "permission-denied");
      const retriedVerify = await r.door({ owner: r.owner, request: helper.request });
      must(retriedVerify.status === 200 && retriedVerify.body.attested === true, JSON.stringify(retriedVerify));
      const retriedCommit = await r.door(commitBody(r, helper.request, uid));
      answered(retriedCommit);
      must(retriedCommit.body.wrote === true && retriedCommit.body.lifecycleUid === uid, JSON.stringify(retriedCommit));
      await refuseRunStart(r, r.startRun(admission), 403, "permission-denied", {
        readRunStarterAdmission: async () => { throw new EpEnvelopeError("permission-denied", "fixture run revoked"); },
      });
    } },
    { id: "D27", label: "a run revoked or unreadable during the handoff is not attested by commit, the retry is refused too, and no other helper can use the start", run: async () => {
      const admission = r.admitRun(r.parent());
      const failures = [
        { revoked: true, failedRead: 2, puts: ["prepared"] },
        { revoked: false, failedRead: 2, puts: ["prepared"] },
        { revoked: false, failedRead: 3, puts: ["prepared", "admitted"] },
      ];
      for (const { revoked, failedRead, puts } of failures) {
        const helper = r.startRun(admission), uid = mintLifecycleUid(), log: string[] = [];
        const body = commitBody(r, helper.request, uid), over = { parentHandoffKv: recordingKv(r.handoffs, log) };
        const reads: string[] = [];
        const readRunStarterAdmission: NonNullable<DoorOverrides["readRunStarterAdmission"]> = async runId => {
          reads.push(runId);
          if (reads.length < failedRead) return admission;
          if (revoked) throw new EpEnvelopeError("permission-denied", "fixture run revoked after the first read");
          throw new Error("fixture admission store unavailable");
        };
        const answer = await r.door(body, { ...over, readRunStarterAdmission });
        must(reads.length === failedRead && reads.every(runId => runId === admission.runId) && same(log, puts), JSON.stringify({ answer, reads, log }));
        await untouched(r, helper, uid);
        const retry = await r.door(body, revoked ? { ...over, readRunStarterAdmission } : over);
        const attempts = [
          { refused: answer, status: 412, code: "failed-precondition", handoff: "unknown" },
          { refused: retry, ...(revoked ? { status: 403, code: "permission-denied", handoff: false }
            : { status: 412, code: "failed-precondition", handoff: "unknown" }) },
        ];
        for (const { refused, status, code, handoff } of attempts) {
          refusedByWrite(refused, status);
          matchesCommitRefusal(refused);
          const state = stateOf(refused);
          must(refused.body.code === code && state?.handoffPrepared === handoff && state.handoffAdmitted === handoff && state.handoffReleased === handoff &&
            state.uidClaimed === false && state.handoffConsumed === false && state.rowWritten === false && state.pinWritten === false, JSON.stringify(refused));
        }
        must(same(log, puts), JSON.stringify(log));
        await untouched(r, helper, uid);
        await refuseRunStart(r, rivalRunStart(r, helper, admission.runId), 403, "permission-denied", over);
        must(same(log, puts), JSON.stringify(log));
      }
    } },
    { id: "D28", label: "a run enrolls no further helper once its starter may not start agents, before the claim and at the locked write; the helper enrolled before stays", run: async () => {
      const chain = async () => {
        const middle = await r.start(r.parent(), { target: { capabilities: ["spawn", "run", "tags"], role: undefined } });
        answered(await r.door(commitBody(r, middle.request, mintLifecycleUid())));
        const starter = findManagedActor(r.dir, r.owner, middle.actor);
        if (!starter?.lifecycleUid) throw new Error("the run starter was not enrolled");
        const target = { owner: r.owner, actor: starter.actor, lifecycleUid: starter.lifecycleUid }, admission = r.admitRun(starter);
        const occurrence = captureGrantOccurrence(r.dir, admission.caller)?.grantOccurrence;
        const lose = () => {
          narrowAttestedManagedChild(r.dir, target, starter, { scope: ["tags"] });
          must(occurrence !== undefined && captureGrantOccurrence(r.dir, admission.caller)?.grantOccurrence === occurrence, "the cut started a new grant occurrence");
        };
        // Every helper asks only for what the starter still holds after the cut, so nothing else can refuse it.
        const helper = () => r.startRun(admission, { target: { capabilities: ["tags"], role: undefined } });
        return { admission, lose, helper };
      };
      const refusal = (runId: string, answer: DoorAnswer) =>
        must(String(answer.body.error).includes(`run ${runId}'s starter`) && String(answer.body.error).includes("may not start agents now"), JSON.stringify(answer));

      const early = await chain(), first = early.helper(), firstUid = mintLifecycleUid();
      answered(await r.door(commitBody(r, first.request, firstUid)));
      const bytes = r.rowBytes(first.actor), late = early.helper(), log: string[] = [];
      early.lose();
      const { verified, result } = await refuseRunStart(r, late, 403, "permission-denied", { parentHandoffKv: recordingKv(r.handoffs, log) });
      refusal(early.admission.runId, verified);
      refusal(early.admission.runId, result);
      must(log.length === 0, "a start of a stopped starter reached the handoff");
      const replay = await r.door(commitBody(r, first.request, firstUid));
      answered(replay);
      must(replay.body.wrote === false && r.rowBytes(first.actor) === bytes, "the helper enrolled before the cut changed");

      const racing = await chain(), helper = racing.helper(), uid = mintLifecycleUid();
      const answer = await r.door(commitBody(r, helper.request, uid), { parentHandoffKv: afterConsume(r.handoffs, racing.lose) });
      refusedByWrite(answer, 403);
      matchesCommitRefusal(answer);
      refusal(racing.admission.runId, answer);
      const state = stateOf(answer);
      must(answer.body.code === "permission-denied" && state?.uidClaimed === true && state.handoffConsumed === true && state.rowWritten === false && state.pinWritten === false, JSON.stringify(answer));
      must(findManagedActor(r.dir, r.owner, helper.actor) === undefined, "the locked write enrolled a helper of a stopped starter");
    } },
    { id: "D29", label: "a starter that loses a right between the check and the locked write is told so: permission denied, with nothing left unknown and no row", run: async () => {
      const middle = await r.start(r.parent(), { target: { capabilities: ["spawn"], role: undefined } });
      answered(await r.door(commitBody(r, middle.request, mintLifecycleUid())));
      const starter = findManagedActor(r.dir, r.owner, middle.actor);
      if (!starter?.lifecycleUid) throw new Error("the starter was not enrolled");
      const target = { owner: r.owner, actor: starter.actor, lifecycleUid: starter.lifecycleUid };
      const helper = await r.start(starter, { target: { capabilities: [], role: undefined } }), uid = mintLifecycleUid();
      const answer = await r.door(commitBody(r, helper.request, uid),
        { parentHandoffKv: afterConsume(r.handoffs, () => { narrowAttestedManagedChild(r.dir, target, starter, { allowPublish: ["general"] }); }) });
      refusedByWrite(answer, 403);
      matchesCommitRefusal(answer);
      const said = String(answer.body.error), state = stateOf(answer);
      must(said.startsWith(`agent "${helper.actor}" would exceed its spawner's grant - delegation only narrows: post [chan.a] beyond [general]`), said);
      must(answer.body.code === "permission-denied" && state?.uidClaimed === true && state.handoffConsumed === true && state.rowWritten === false && state.pinWritten === false, JSON.stringify(answer));
      must(findManagedActor(r.dir, r.owner, helper.actor) === undefined, "the locked write enrolled a helper beyond its starter");
    } },
    { id: "D30", label: "a connected chat that starts a helper under a taken name hears that the name is taken and by whom; under a free name it is attested", run: async () => {
      const parent = r.parent(), live = { liveAdmission: async () => ({ recheck: async () => {}, claim: async () => {} }) } as unknown as Parameters<Rig["door"]>[1];
      const ask = async (actor?: string) => {
        const helper = await r.start(parent, { command: "live-spawn", ...(actor !== undefined ? { actor } : {}) });
        return { helper, answer: await r.door({ owner: r.owner, request: helper.request }, live) };
      };
      const free = await ask();
      must(free.answer.status === 200 && free.answer.body.attested === true, `control: ${JSON.stringify(free.answer)}`);
      const agent = r.name();
      grantManagedActor(r.dir, { owner: r.owner, actor: agent, lifecycleUid: mintLifecycleUid(), tokenHash: "a".repeat(64), parent: `${r.owner}.${parent.actor}`,
        scope: [], allowSubscribe: ["general"], allowPublish: ["general"], custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const chat = `chat_${"c".repeat(26)}`, admittedAt = Date.now();
      must(createPendingChatSessionRow(r.dir, { owner: r.owner, actor: chat, lifecycleUid: mintLifecycleUid(), holderHash: "c".repeat(64),
        scope: [], allowSubscribe: ["general"], allowPublish: [], admittedAt, expiresAt: admittedAt + 60_000, state: "pending",
        parentPin: { actor: "cli", lifecycleUid: mintLifecycleUid(), headRevision: 1, rowDigest: "b".repeat(64) } }).created, "the fixture did not create its chat row");
      for (const [actor, holder] of [[agent, "another agent"], [r.parent().actor, "a signed-in person"], [chat, "a chat session"]] as const) {
        const { answer } = await ask(actor);
        must(answer.status === 409 && answer.body.error === `The name "${actor}" is already taken by ${holder}. Start the helper under another name.`, `${holder}: ${JSON.stringify(answer)}`);
      }
    } },
    { id: "D31", label: "a name held by an agent of another Manager is refused with what to do, before anything is claimed and also when it was taken after the check; the holder's row stays as it is", run: async () => {
      const parent = r.parent(), heldAt = mintLifecycleUid();
      const agentOf = (instanceId: string, lifecycleUid: string) => (actor: string) => grantManagedActor(r.dir, { owner: r.owner, actor, lifecycleUid, tokenHash: "d".repeat(64), parent: `${r.owner}.${parent.actor}`,
        scope: [], allowSubscribe: ["general"], allowPublish: ["general"], custody: { kind: "remote-manager", instanceId } });
      const elsewhere = (name: string) => `the name "${name}" is held by an agent that this Manager did not start; stop it where it was started, or choose another name`;
      const early = await r.start(parent);
      agentOf(mintLifecycleUid(), mintLifecycleUid())(early.actor);
      const before = r.rowBytes(early.actor), first = await refuseHeldAlias(r, early, mintLifecycleUid());
      must(first.body.error === elsewhere(early.actor) && r.rowBytes(early.actor) === before, JSON.stringify(first));
      const person = (actor: string) => grantActor(r.dir, { owner: r.owner, actor, scope: [], allowSubscribe: ["general"], allowPublish: ["general"] });
      for (const [take, sentence] of [
        [agentOf(INSTANCE, heldAt), (name: string) => `the alias "${name}" is held at lifecycle ${heldAt}`],
        [agentOf(mintLifecycleUid(), mintLifecycleUid()), elsewhere],
        [person, (name: string) => `the alias "${name}" is already held by an interactive grant`],
      ] as const) {
        const helper = await r.start(parent), uid = mintLifecycleUid();
        let taken: string | undefined;
        const answer = await r.door(commitBody(r, helper.request, uid), { parentHandoffKv: afterConsume(r.handoffs, () => { take(helper.actor); taken = JSON.stringify(loadActorLedger(r.dir).find(row => row.actor === helper.actor)); }) });
        refusedByWrite(answer, 409);
        matchesCommitRefusal(answer);
        must(answer.body.error === `${sentence(helper.actor)}: the uid ${uid} is claimed and the handoff consumed, and no row was written`, JSON.stringify(answer));
        must(taken !== undefined && JSON.stringify(loadActorLedger(r.dir).find(row => row.actor === helper.actor)) === taken, "the holder's row changed");
      }
    } },
  ];
}

/** The enrollment of `first` under the start `s`, as the Manager sends it when the agent is started again. */
const under = (s: Started, first: Started, over: Partial<Started["request"]> = {}): Started["request"] =>
  ({ ...s.request, requestId: first.request.requestId, target: first.request.target, ...over });

/** What the host keeps of one enrolled agent, byte for byte. */
const kept = async (r: Rig, actor: string, uid: string): Promise<string> =>
  JSON.stringify([r.rowBytes(actor), readFileSync(pinFile(r, actor), "utf8"), await reservationBytes(r, uid)]);

/** An agent whose attested enrollment the host wrote. Its answer counts as lost. */
async function lostAnswer(r: Rig, first: Started, narrower: Narrower) {
  const uid = mintLifecycleUid(), answer = await r.door(commitBody(r, first.request, uid, narrower));
  answered(answer);
  must(answer.body.wrote === true && findManagedActor(r.dir, r.owner, first.actor)?.lifecycleUid === uid, `control: ${JSON.stringify(answer)}`);
  /** One repeat of it that is refused: the refusal names why, no handoff is written, and nothing kept of the agent changes. */
  const refused = async (what: string, request: Started["request"], text: RegExp, o: { uid?: string; narrower?: Narrower; status?: number; over?: DoorOverrides } = {}) => {
    const before = await kept(r, first.actor, uid), log: string[] = [];
    const reply = await r.door(commitBody(r, request, o.uid ?? uid, o.narrower ?? narrower), { parentHandoffKv: recordingKv(r.handoffs, log), ...o.over });
    must(reply.status === (o.status ?? 409) && text.test(String(reply.body.error)), `${what}: ${JSON.stringify(reply)}`);
    matchesCommitRefusal(reply);
    must(log.length === 0 && await kept(r, first.actor, uid) === before, `${what}: something changed`);
  };
  return { uid, answer, refused };
}

const HANDOFF = /does not match the admitted child handoff/, UNRESOLVED = /^replay unresolved: no attempt-bound evidence/;

/** A start that is repeated because its answer was lost (SPEC 13.1), for an agent that the door enrolled. */
function repeatedStartCells(r: Rig): Cell[] {
  const target = { capabilities: ["run", "tags"] }, narrower: Narrower = { capabilities: ["tags"], allowSubscribe: ["general", "chan.a"] };
  return [
    { id: "D32", label: "a start repeated after a lost answer is attested, gets the enrolled agent, writes nothing, and is then used up", run: async () => {
      const parent = r.parent(), first = await r.start(parent, { target }), { uid, answer } = await lostAnswer(r, first, narrower);
      const second = await r.start(parent, { actor: first.actor }), request = under(second, first), before = await kept(r, first.actor, uid), log: string[] = [];
      let claims = 0;
      const over: DoorOverrides = { parentHandoffKv: recordingKv(r.handoffs, log), claimUid: async () => { claims++; return "burned"; } };
      const verified = await r.door({ owner: r.owner, request }, over);
      must(second.subject !== first.subject && verified.status === 200 && verified.body.attested === true && verified.body.parent === `${r.owner}.${parent.actor}`, JSON.stringify(verified));
      for (const time of ["the repeat", "the repeat again"]) {
        const again = await r.door(commitBody(r, request, uid, narrower), over);
        answered(again);
        must(again.body.wrote === false && again.body.lifecycleUid === uid && again.body.parent === `${r.owner}.${parent.actor}` && isDeepStrictEqual(again.body.final, answer.body.final), `${time}: ${JSON.stringify(again)}`);
      }
      must(log.length === 0 && claims === 0 && await kept(r, first.actor, uid) === before, "the repeat wrote something");
      const other = r.name(), taken = r.requestFor(other, newActorToken().tokenHash, second.subject), otherUid = mintLifecycleUid();
      const refusals = [await r.door({ owner: r.owner, request: taken }, over), await r.door(commitBody(r, taken, otherUid), over)];
      must(refusals.every(reply => reply.status === 403 && /taken by another enrollment/.test(String(reply.body.error))), JSON.stringify(refusals));
      must(findManagedActor(r.dir, r.owner, other) === undefined && await reservationBytes(r, otherUid) === undefined, "the start enrolled a second agent");
      const exact = await r.door(commitBody(r, first.request, uid, narrower), over);
      answered(exact);
      must(exact.body.wrote === false && await kept(r, first.actor, uid) === before, "the first start no longer answers");
    } },
    { id: "D33", label: "a repeated start gets the rights the agent has now: one that was taken away does not come back, and a starter that was granted anew refuses it", run: async () => {
      const parent = r.parent(), first = await r.start(parent, { target }), { uid, answer, refused } = await lostAnswer(r, first, narrower);
      const had = answer.body.final as { scope: string[]; allowPublish: string[] };
      must(same(had.scope, ["tags"]) && same(had.allowPublish, ["general", "chan.a"]), `control: ${JSON.stringify(had)}`);
      const identity = { owner: r.owner, actor: first.actor, lifecycleUid: uid };
      narrowAttestedManagedChild(r.dir, identity, findManagedActor(r.dir, r.owner, first.actor)!, { scope: [], allowPublish: ["general"] });
      const before = await kept(r, first.actor, uid), again = await r.door(commitBody(r, under(await r.start(parent, { actor: first.actor }), first), uid, narrower));
      answered(again);
      const final = again.body.final as typeof had;
      must(again.body.wrote === false && same(final.scope, []) && same(final.allowPublish, ["general"]) && await kept(r, first.actor, uid) === before, JSON.stringify(again));
      const late = await r.start(parent, { actor: first.actor });
      grantActor(r.dir, { owner: r.owner, actor: parent.actor, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      await refused("a starter that was granted anew", under(late, first), /no longer names the original parent grant/, { status: 403 });
    } },
    { id: "D34", label: "what a repeated start is refused for, each with the agent's records byte for byte", run: async () => {
      const parent = r.parent(), first = await r.start(parent, { target }), { uid, refused } = await lostAnswer(r, first, narrower);
      const next = (o: Parameters<Rig["start"]>[1] = {}) => r.start(parent, { actor: first.actor, ...o });
      const RIGHTS = /asks for other rights than the row held/;
      await refused("another narrowing", under(await next(), first), RIGHTS, { narrower: { ...narrower, allowPublish: ["general"] } });
      await refused("a request for less", under(await next(), first, { target: { ...first.request.target, allowPublish: ["general"] } }), RIGHTS);
      await refused("another role", under(await next(), first, { target: { ...first.request.target, role: "other" } }), RIGHTS);
      const fresh = mintLifecycleUid();
      await refused("another lifecycle", under(await next(), first), UNRESOLVED, { uid: fresh });
      must(await reservationBytes(r, fresh) === undefined, "another lifecycle was claimed");
      const secret = await next(), said = await r.door({ owner: r.owner, request: secret.request });
      must(said.status === 200 && said.body.attested === false, JSON.stringify(said));
      await refused("another secret", secret.request, UNRESOLVED);

      const rival = under(await r.start(r.parent(), { actor: first.actor }), first), asked = await r.door({ owner: r.owner, request: rival });
      must(asked.status === 200 && asked.body.attested === false, JSON.stringify(asked));
      await refused("a start of another agent with the same rights", rival, HANDOFF);
      const instanceId = mintLifecycleUid(), gate = await r.observeManagerGate(INSTANCE);
      if (!gate) throw new Error("fixture Manager gate is absent");
      const theirs: DoorOverrides = { observeManagerGate: async () => ({ ...gate, principal: remoteManagerServePrincipal(r.owner, instanceId) }) };
      const elsewhere = await next({ instanceId });
      await refused("another Manager that knows the digest", under(elsewhere, first), /is held by an agent that this Manager did not start/, { over: theirs });
      await refused("a start that another Manager serves", under(await next(), first, { spawn: { served: elsewhere.subject } }), /must name a manager spawn request served on this instance/, { status: 403 });
      const stranger = await r.start(r.parent({ owner: `u_${"w".repeat(26)}` }));
      await refused("a start of another owner", under(await next(), first, { spawn: { served: stranger.subject } }), /asked for by a caller of the manager's own owner/, { status: 403 });

      const used = await r.start(parent);
      answered(await r.door(commitBody(r, used.request, mintLifecycleUid())));
      await refused("a start that enrolled another agent", under(used, first), UNRESOLVED);
      const begun = await next();
      await authorizeChildHandoff(r.handoffs, r.space, begun.subject, { another: "child" }, async () => false);
      await refused("a start with an unfinished handoff", under(begun, first), HANDOFF);
      const live = { liveAdmission: async () => ({ recheck: async () => {}, claim: async () => {} }) } as unknown as DoorOverrides;
      const dedicated = under(await next({ command: "live-spawn" }), first), told = await r.door({ owner: r.owner, request: dedicated }, live);
      must(told.status === 409 && told.body.error === `The name "${first.actor}" is already taken by another agent. Start the helper under another name.`, JSON.stringify(told));
      await refused("a new start on the dedicated ingress", dedicated, HANDOFF, { over: live });
      const unread = new Proxy(r.handoffs, { get: (kv, member) => {
        if (member === "get") return async () => { throw new Error("the store did not answer"); };
        const value = Reflect.get(kv, member, kv) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(kv) : value;
      } });
      await refused("handoffs that cannot be read", under(await next(), first), /could not be read, so nothing was changed; try again/, { status: 503, over: { parentHandoffKv: unread } });
      await refused("a run's start", under(r.startRun(r.admitRun(parent), { actor: first.actor }), first), HANDOFF);

      const again = await r.door(commitBody(r, under(await next(), first), uid, narrower));
      answered(again);
      must(again.body.wrote === false && again.body.lifecycleUid === uid, `after all that: ${JSON.stringify(again)}`);
      rmSync(join(r.dir, "parent-evidence", `attempt.${contractDigest([r.space, first.subject]).slice(7)}.json`));
      await refused("the first start without its receipt", first.request, HANDOFF);
    } },
    { id: "D35", label: "a run's helper whose answer was lost is answered under that run's next start of it, and under no other", run: async () => {
      const starter = r.parent(), run = r.admitRun(starter), first = r.startRun(run, { target }), { uid, answer, refused } = await lostAnswer(r, first, narrower);
      const next = (admission = run) => under(r.startRun(admission, { actor: first.actor }), first), before = await kept(r, first.actor, uid);
      const request = next(), verified = await r.door({ owner: r.owner, request }), again = await r.door(commitBody(r, request, uid, narrower));
      must(verified.status === 200 && verified.body.attested === true, JSON.stringify(verified));
      answered(again);
      must(again.body.wrote === false && again.body.lifecycleUid === uid && isDeepStrictEqual(again.body.final, answer.body.final) && await kept(r, first.actor, uid) === before, JSON.stringify(again));
      await refused("another run's start", next(r.admitRun(starter)), HANDOFF);
      await refused("a person's start", under(await r.start(starter, { actor: first.actor }), first), HANDOFF);
      await refused("a run without an admission", next(), HANDOFF, { over: { readRunStarterAdmission: async () => undefined } });
      await refused("a run admitted anew", next(), HANDOFF, { over: { readRunStarterAdmission: async () => ({ ...run, admittedAt: run.admittedAt + 1 }) } });
      await refused("a run that cannot be read", next(), /could not be read/, { status: 503, over: { readRunStarterAdmission: async () => { throw new Error("no answer"); } } });
    } },
  ];
}

export function managedAttestedDoorCells(r: Rig): Cell[] {
  const fresh = async (over: Parameters<Rig["start"]>[1] = {}) => { const parent = r.parent(), s = await r.start(parent, over); return { parent, s, uid: mintLifecycleUid() }; };
  return [
    ...runEnrollmentCells(r),
    ...repeatedStartCells(r),
    { id: "D-managed-starter", label: "a hosted request without a spawn uses its manager as starter; an attested write needs a served spawn", run: async () => {
      // grantActor and grantManagedActor are operator writes. These requests are from the signed-in, non-admin manager actor.
      const channel = eventChannel({ owner: `u_${"z".repeat(26)}`, actor: "speaker" });
      const parent = r.parent({ allowSubscribe: ["events.>"] });
      const target = { subscribe: [], allowSubscribe: [channel], allowPublish: [] };
      const noSpawn = await r.start(parent, { served: false, target });
      const uid = mintLifecycleUid();
      const refused = await r.door(commitBody(r, noSpawn.request, uid));
      must(refused.status === 412 && String(refused.body.error).includes("needs a served spawn"), JSON.stringify(refused));
      await untouched(r, noSpawn, uid);

      const manager = grantActor(r.dir, { owner: r.owner, actor: noSpawn.request.actor, scope: ["supervise", ...PARENT_SCOPE],
        allowSubscribe: [...PARENT_ACL, "events.>"], allowPublish: PARENT_ACL });
      await r.enroll(noSpawn.request);
      must(findManagedActor(r.dir, r.owner, noSpawn.actor)?.parent === `${r.owner}.${manager.actor}`, "hosted enrollment did not store its manager as starter");
      const served = await r.start(parent, { target });
      answered(await r.door(commitBody(r, served.request, mintLifecycleUid())));
      must(findManagedActor(r.dir, r.owner, served.actor)?.parent === `${r.owner}.${parent.actor}`, "attested enrollment did not store the observed starter");
    } },
    ...(["own-event", "admin", "legacy"] as const).map(mode => ({ id: `D19-${mode}`, label: `restore channels under the native ${mode} delegation rules`, run: async () => {
      const actor = r.name();
      let parent = r.parent(mode === "admin" ? { scope: ["admin"], allowSubscribe: [], allowPublish: [] }
        : mode === "legacy" ? { allowSubscribe: ["general", "chan.a", "ext.>"] } : {});
      if (mode === "own-event") parent = grantActor(r.dir, { ...parent, allowPublish: ["general", "chan.a", eventChannel(parent)] });
      const s = await r.start(parent, { actor, target: {
        subscribe: [], allowSubscribe: ["general", "chan.a", ...(mode === "legacy" ? ["ext.>"] : [])],
        allowPublish: ["general", "chan.a", ...(mode === "own-event" ? [eventChannel({ owner: r.owner, actor })] : [])],
      } });
      const uid = mintLifecycleUid(), target = { owner: r.owner, actor, lifecycleUid: uid };
      answered(await r.door(commitBody(r, s.request, uid)));
      const held = findManagedActor(r.dir, r.owner, actor)!;
      const cut = narrowAttestedManagedChild(r.dir, target, held, { allowSubscribe: ["general", ...(mode === "legacy" ? ["ext.>"] : [])] });
      const restored = restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: held.allowSubscribe }, false);
      must(same(restored.allowSubscribe, held.allowSubscribe) && same(restored.allowPublish, held.allowPublish), "restore did not preserve the admitted channel lists");
    } })),
    { id: "D19-split", label: "a legacy admission ceiling cannot restore a plugin channel under a chat wildcard once the route is on", run: async () => {
      const parent = r.parent({ allowSubscribe: [">"] });
      const plugin = "ext.slack.room";
      const s = await r.start(parent, { target: { allowSubscribe: ["general", plugin] } });
      const uid = mintLifecycleUid(), target = { owner: r.owner, actor: s.actor, lifecycleUid: uid };
      answered(await r.door(commitBody(r, s.request, uid)));
      const cut = narrowAttestedManagedChild(r.dir, target, findManagedActor(r.dir, r.owner, s.actor)!, { allowSubscribe: ["general"] });
      const bytes = r.rowBytes(s.actor);
      await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: ["general", plugin] }, true));
      must(r.rowBytes(s.actor) === bytes, "a chat wildcard restored plugin access with the route on");
      const restored = restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: ["general", plugin] }, false);
      must(restored.allowSubscribe.includes(plugin), "the legacy route did not recognize the same channel as chat");
    } },
    { id: "D19-retire", label: "retirement prepares exact recovery of a copied restricted grant", run: async () => {
      const { s, uid } = await fresh();
      const target = { owner: r.owner, actor: s.actor, lifecycleUid: uid };
      answered(await r.door(commitBody(r, s.request, uid)));
      const row = findManagedActor(r.dir, r.owner, s.actor)!;
      const cut = narrowAttestedManagedChild(r.dir, target, row, { allowSubscribe: ["general"] });
      const copy = mkdtempSync(join(r.dir, "copy-"));
      try {
        // Copy only the grant under test and its pin; other cells share the rig ledger.
        const rowFile = ledgerRowFilename(r.owner, s.actor);
        mkdirSync(managedActorLedgerDir(copy), { mode: 0o700 });
        mkdirSync(join(copy, "parent-evidence"), { mode: 0o700 });
        cpSync(join(managedActorLedgerDir(r.dir), rowFile), join(managedActorLedgerDir(copy), rowFile));
        cpSync(pinFile(r, s.actor), join(copy, "parent-evidence", basename(pinFile(r, s.actor))));
        await refuses(async () => loadActorLedger(copy));
        await refuses(async () => findManagedActor(copy, r.owner, s.actor));
        let footprint = 0;
        const { spawn: _spawn, ...manager } = s.request;
        const request = { ...manager, kind: "manager-managed-agent-prepare-retirement", target, opId: managedRetirementOpId(uid) };
        const deprovision = async (owner: string, actor: string, lifecycleUid: string, channels: string[]) => {
          must(same({ owner, actor, lifecycleUid }, target) && same(channels, cut.allowSubscribe), "the retirement prepared another footprint");
          footprint++;
        };
        const wrongUid = mintLifecycleUid();
        await r.prepareRetirement(copy, { ...request, target: { ...target, lifecycleUid: wrongUid }, opId: managedRetirementOpId(wrongUid) }, deprovision);
        must(footprint === 0, "a different lifecycle triggered footprint removal");
        await refuses(async () => loadActorLedger(copy));
        const answer = await r.prepareRetirement(copy, request, deprovision);
        must(footprint === 1 && (answer as { prepared?: boolean }).prepared === true, "retirement was not prepared");
        must(loadActorLedger(copy).every(({ actor }) => actor !== s.actor) && same(findManagedActor(r.dir, r.owner, s.actor), cut), "listing did not recover or the source was changed");
        rmSync(pinFile(r, s.actor));
        await refuses(async () => findManagedActor(r.dir, r.owner, s.actor));
        await r.prepareRetirement(r.dir, request, deprovision);
        must(footprint === 2 && findManagedActor(r.dir, r.owner, s.actor) === undefined, "the normal door did not retire the row after pin loss");
      } finally { rmSync(copy, { recursive: true, force: true }); }
    } },
    { id: "D19", label: "a trusted host can give back channels within both ceilings, without restoring tags", run: async () => {
      const { parent, s, uid } = await fresh({ target: { capabilities: ["run", "tags"] } });
      const body = commitBody(r, s.request, uid);
      answered(await r.door(body));
      const held = findManagedActor(r.dir, r.owner, s.actor);
      if (!held?.originalDelegation) throw new Error("fixture did not enroll an attested agent");
      const target = { owner: r.owner, actor: s.actor, lifecycleUid: uid };
      const cut = narrowAttestedManagedChild(r.dir, target, held, { scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"] });
      const bytes = r.rowBytes(s.actor);
      await inner("D19", 9, [
        ["a channel outside the original ceiling is refused", async () => { await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: ["general", "chan.b"] }, false)); }],
        ["widening mixed with a cut is refused", async () => { await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: ["general", "chan.a"], allowPublish: [] }, false)); }],
        ["putting tags back through channel restoration is refused", async () => { await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cut, { scope: ["run", "tags"] } as never, false)); }],
        ["the pre-cut expected row is stale", async () => must((await refuses(async () => restoreAttestedManagedChannels(r.dir, target, held, {}, false))) instanceof StoredGrantChanged, "stale expected grant was accepted")],
        ["a different lifecycle is refused and none of these calls wrote", async () => must((await refuses(async () => restoreAttestedManagedChannels(r.dir, { ...target, lifecycleUid: mintLifecycleUid() }, cut, {}, false))) instanceof StoredGrantChanged && r.rowBytes(s.actor) === bytes, "wrong lifecycle or a refusal changed storage")],
        ["an inherited role or channel list cannot change the stored grant", () => {
          const channels = Object.create({ role: null, allowPublish: held.allowPublish }) as { allowPublish?: string[] };
          const restored = restoreAttestedManagedChannels(r.dir, target, cut, channels, false);
          must(restored.role === cut.role && same(restored.allowPublish, cut.allowPublish) && r.rowBytes(s.actor) === bytes, "inherited fields changed the grant");
        }],
        ["channel restoration keeps the exact edge, lifecycle and narrowed scope", () => {
          const restored = restoreAttestedManagedChannels(r.dir, target, cut, { allowSubscribe: held.allowSubscribe, allowPublish: held.allowPublish }, false);
          must(same(restored.allowSubscribe, held.allowSubscribe) && same(restored.allowPublish, held.allowPublish) && same(restored.scope, ["run"]) && same(restored.originalDelegation, held.originalDelegation) && restored.lifecycleUid === uid, "restore changed more than channels");
        }],
        ["an enrollment replay sees restored channels but does not restore tags", async () => {
          const replay = await r.door(body);
          answered(replay);
          const final = replay.body.final as Record<string, unknown>;
          must(replay.body.wrote === false && same(final.allowSubscribe, held.allowSubscribe) && same(final.scope, ["run"]), "replay lost the channel restoration or revived tags");
        }],
        ["a parent edit cannot restore authority to its replaced starter occurrence", async () => {
          const cutAgain = narrowAttestedManagedChild(r.dir, target, findManagedActor(r.dir, r.owner, s.actor)!, { allowSubscribe: ["general"], allowPublish: ["general"] });
          const afterCut = r.rowBytes(s.actor);
          grantActor(r.dir, { ...parent, allowSubscribe: ["general"], allowPublish: ["general"] });
          await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cutAgain, { allowSubscribe: held.allowSubscribe }, false));
          grantActor(r.dir, parent);
          await refuses(async () => restoreAttestedManagedChannels(r.dir, target, cutAgain, { allowSubscribe: held.allowSubscribe }, false));
          must(r.rowBytes(s.actor) === afterCut, "a replaced starter occurrence was adopted");
        }],
      ]);
    } },
    { id: "D18", label: "a live enrollment's attested grant can be narrowed at the same lifecycle", run: async () => {
      const { s, uid } = await fresh({ target: { capabilities: ["run", "tags"] } });
      const body = commitBody(r, s.request, uid);
      answered(await r.door(body));
      const current = findManagedActor(r.dir, r.owner, s.actor);
      if (!current?.originalDelegation || !current.tokenHash || !current.custody || !current.scope.includes("tags"))
        throw new Error("fixture did not enroll an attested agent with tags");
      const { originalDelegation } = current;
      const target = { owner: r.owner, actor: s.actor, lifecycleUid: uid };
      const cutChannels = { allowSubscribe: ["general"], allowPublish: ["general"] };
      const intermediate = withManagedGrantTransaction(r.dir, tx => tx.narrowAttestedManagedChild(target, current, cutChannels));
      const narrowed = narrowAttestedManagedChild(r.dir, target, intermediate, { scope: ["run"] });
      const next = findManagedActor(r.dir, r.owner, s.actor);
      const stored = r.rowBytes(s.actor);
      await inner("D18", 11, [
        ["the channel cut keeps tags", () => must(same(intermediate.allowSubscribe, ["general"]) && intermediate.scope.includes("tags"), "channel cut changed scope or kept the removed channel")],
        ["the tags cut removes tags and keeps the remaining channel", () => must(same(next, narrowed) && same(narrowed.scope, ["run"]) && same(narrowed.allowSubscribe, ["general"]), "fresh read did not see the cut")],
        ["the starter edge, original occurrence, custody and lifecycle survive", () => must(next?.lifecycleUid === uid && same(next.originalDelegation, originalDelegation) && same(next.custody, current.custody) && next.tokenHash === current.tokenHash && captureGrantOccurrence(r.dir, { ...target, uid })?.grantOccurrence === originalDelegation.grantOccurrence, "cut changed the lifecycle or starter edge")],
        ["a wider grant is refused", async () => { await refuses(async () => narrowAttestedManagedChild(r.dir, target, narrowed, { allowSubscribe: ["general", "chan.a"] })); }],
        ["a change to the starter is refused", async () => { await refuses(async () => narrowAttestedManagedChild(r.dir, target, narrowed, { parent: `${r.owner}.other` } as never)); }],
        ["an older expected row is refused", async () => must((await refuses(async () => narrowAttestedManagedChild(r.dir, target, current, {}))) instanceof StoredGrantChanged, "stale expected grant was accepted")],
        ["another lifecycle is refused against the stored row", async () => {
          const lifecycleUid = mintLifecycleUid();
          must((await refuses(async () => narrowAttestedManagedChild(r.dir, { ...target, lifecycleUid }, { ...narrowed, lifecycleUid }, {}))) instanceof StoredGrantChanged, "foreign lifecycle was accepted");
        }],
        ["a no-op keeps the revision and the row bytes", () => must(same(narrowAttestedManagedChild(r.dir, target, narrowed, {}), narrowed) && r.rowBytes(s.actor) === stored, "a refusal or no-op changed storage")],
        ["the persisted restriction advances its revision for each cut", () => must(intermediate.restrictionRevision === 1 && narrowed.restrictionRevision === 2, "unexpected restriction revisions")],
        ["a fresh process reads only the stored grant", () => {
          const ledgerUrl = new URL("../src/ledger.ts", import.meta.url).href;
          const read = `const { findManagedActor } = await import(process.argv[1]);
            const row = findManagedActor(...process.argv.slice(2));
            console.log(JSON.stringify({ scope: row.scope, allowSubscribe: row.allowSubscribe, revision: row.restrictionRevision }));`;
          const output = execFileSync(process.execPath, [...process.execArgv, "--input-type=module", "-e", read, ledgerUrl, r.dir, r.owner, s.actor], { encoding: "utf8", timeout: 15_000 });
          must(same(JSON.parse(output), { scope: ["run"], allowSubscribe: ["general"], revision: 2 }), "a fresh process saw a different grant");
        }],
        ["the existing broker read cut consumes the effective row", async () => {
          const acls = await openAclRegistry(r.wire.nc, r.space, { create: true });
          await commitAcl(acls, `${r.owner}.${s.actor}`, uid, current.allowSubscribe);
          const outcome = await narrowGrantedReads(acls, target, async () => {
            const grant = findManagedActor(r.dir, r.owner, s.actor);
            if (!grant || grant.lifecycleUid === undefined) throw new Error("fixture grant is missing");
            return { ...grant, lifecycleUid: grant.lifecycleUid };
          });
          must(outcome === "narrowed" && same((await readAcl(acls, `${r.owner}.${s.actor}`, uid))?.record.allowSubscribe, ["general"]), "broker ACL retained the removed channel");
        }],
      ]);
      const replay = await r.door(body);
      answered(replay);
      const final = replay.body.final as Record<string, unknown>;
      must(replay.body.wrote === false && same(final.scope, ["run"]) && same(final.subscribe, ["general"]) && same(final.allowSubscribe, ["general"]) && same(final.allowPublish, ["general"]), "replay returned the original wider grant");
    } },
    { id: "D2", label: "through the door: a valid proof with a fresh uid commits with wrote true, the row has the edge to the observed spawner, the pin is written, final equals the request's grant, the uid is claimed and the handoff is consumed once", run: async () => {
      const { parent, s, uid } = await fresh(), log: string[] = [];
      const res = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      const row = findManagedActor(r.dir, r.owner, s.actor);
      await inner("D2", 6, [
        ["the door answers 200 committed with wrote true", () => { answered(res); must(res.body.wrote === true, `wrote=${JSON.stringify(res.body.wrote)}`); }],
        ["the answer names owner, actor, lifecycleUid, instanceId, serveEpoch and parent", () => must(res.body.owner === r.owner && res.body.actor === s.actor && res.body.lifecycleUid === uid &&
          res.body.instanceId === INSTANCE && res.body.serveEpoch === 4 && res.body.parent === `${r.owner}.${parent.actor}`, JSON.stringify(res.body))],
        ["the row has the edge to the observed spawner", () => {
          const edge = row?.originalDelegation;
          must(row?.lifecycleUid === uid && edge !== undefined && edge.parent.lifecycleUid === parent.lifecycleUid && edge.occurrence.kind === "issued-spawn" && edge.occurrence.subject === s.subject,
            "no row, or an edge that does not name the observed spawn and parent");
        }],
        ["the pin is written and is the edge's occurrence", () => must(captureGrantOccurrence(r.dir, { owner: r.owner, actor: s.actor, uid })?.grantOccurrence === row?.originalDelegation?.grantOccurrence, "no pin, or a pin that is not the edge's")],
        ["final equals the request's grant and the row", () => must(same(res.body.final, { subscribe: ["general"], allowSubscribe: row?.allowSubscribe, allowPublish: row?.allowPublish, scope: ["run"], role: "worker", eventPayloads: false }) &&
          same(row?.allowSubscribe, ["general", "chan.a"]) && same(row?.allowPublish, ["general", "chan.a"]), JSON.stringify(res.body.final))],
        ["the uid is claimed and the handoff is consumed once", async () => must(await reservationBytes(r, uid) !== undefined && log.filter(step => step === "consumed").length === 1 &&
          await childHandoffWasConsumed(r.handoffs, r.space, s.subject), `consume puts: ${log.filter(step => step === "consumed").length}`)],
      ]);
    } },
    { id: "D3", label: "through the door: a narrower inside the request, the row, the answer's final and the pin carry the narrowed grant, with eventPayloads false when the host withholds payloads", run: async () => {
      const { s, uid } = await fresh({ target: { eventPayloads: undefined } });
      const res = await r.door(commitBody(r, s.request, uid, { allowPublish: ["general"] }), { eventPayloadsWithheld: true });
      const row = findManagedActor(r.dir, r.owner, s.actor);
      await inner("D3", 4, [
        ["the door answers a committed 200", () => answered(res)],
        ["the row carries the narrowed post list", () => must(row !== undefined && same(row.allowPublish, ["general"]), JSON.stringify(row?.allowPublish))],
        ["the answer's final carries the narrowed post list and equals the row", () => must(same((res.body.final as { allowPublish?: unknown } | undefined)?.allowPublish, ["general"]) &&
          same((res.body.final as { allowSubscribe?: unknown } | undefined)?.allowSubscribe, row?.allowSubscribe), JSON.stringify(res.body.final))],
        ["eventPayloads false is in the row and in final, and the edge's ceiling is the narrowed row", () => must(row?.eventPayloads === false && (res.body.final as { eventPayloads?: unknown } | undefined)?.eventPayloads === false &&
          row.originalDelegation !== undefined && same(row.originalDelegation.ceiling, { scope: row.scope, allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish, role: row.role }), "the restriction or the ceiling is missing")],
      ]);
    } },
    { id: "D4", label: "through the door: a narrower wider than the request is refused 403 with nothing claimed, consumed or written: an extra subscribe, allowSubscribe or allowPublish, a role change, an unrequested capability", run: async () => {
      const cases: Array<[string, Narrower]> = [
        ["an extra subscribe", { subscribe: ["general", "chan.a"] }], ["an extra allowSubscribe", { allowSubscribe: ["general", "chan.a", "chan.b"] }],
        ["an extra allowPublish", { allowPublish: ["general", "chan.b"] }], ["a role change", { role: "other" }], ["an unrequested capability", { capabilities: ["run", "tags"] }],
      ];
      await inner("D4", cases.length, cases.map(([what, narrower]): [string, () => Promise<void>] => [`${what} is refused 403, with the attempt state as a CommitRefusal body and nothing claimed, consumed or written`, async () => {
        const { s, uid } = await fresh(), res = await r.door(commitBody(r, s.request, uid, narrower));
        refusedByWrite(res, 403);
        must(res.body.code === "permission-denied" && stateOf(res) !== undefined, `no code or no attempt state: ${JSON.stringify(res.body)}`);
        matchesCommitRefusal(res);
        await untouched(r, s, uid);
      }]));
    } },
    { id: "D5", label: "through the door: a uid already taken, by another attempt or by an ordinary row, is refused 409 conflict: the handoff is not consumed and no row is written", run: async () => {
      const reserved = mintLifecycleUid(), heldUid = mintLifecycleUid();
      precondition(await tryReserveUid(r.reg, reserved, { owner: r.owner, actor: r.name(), mintedBy: "another-operation" }) === "won", "the rig could not reserve the uid");
      grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: [], allowSubscribe: [], allowPublish: [], lifecycleUid: heldUid,
        tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const a = await fresh(), b = await fresh();
      const byAttempt = await r.door(commitBody(r, a.s.request, reserved)), byRow = await r.door(commitBody(r, b.s.request, heldUid));
      await inner("D5", 6, [
        ["a uid taken by another attempt is refused 409 with code conflict and a CommitRefusal body", () => { refusedByWrite(byAttempt, 409); must(byAttempt.body.code === "conflict", JSON.stringify(byAttempt.body.code)); matchesCommitRefusal(byAttempt); }],
        ["…its handoff is not consumed", async () => must(!await childHandoffWasConsumed(r.handoffs, r.space, a.s.subject), "the handoff was consumed")],
        ["…no row is written", () => must(findManagedActor(r.dir, r.owner, a.s.actor) === undefined, "a row was written")],
        ["a uid held by an ordinary row is refused 409 with code conflict and a CommitRefusal body", () => { refusedByWrite(byRow, 409); must(byRow.body.code === "conflict", JSON.stringify(byRow.body.code)); matchesCommitRefusal(byRow); }],
        ["…its handoff is not consumed", async () => must(!await childHandoffWasConsumed(r.handoffs, r.space, b.s.subject), "the handoff was consumed")],
        ["…no row is written", () => must(findManagedActor(r.dir, r.owner, b.s.actor) === undefined, "a row was written")],
      ]);
    } },
    { id: "D6", label: "through the door: each of these is refused with no claim, consume or row, and no ordinary child in its place: a proof that does not verify, no served spawn, a name-only parent, a parent regranted after the observed spawn", run: async () => {
      const cases: Array<[string, () => Promise<{ s: Started; request: Started["request"] }>]> = [
        ["a proof that does not verify", async () => { const { s } = await fresh(); return { s, request: { ...s.request, registrationProof: `sha256:${"f".repeat(64)}` } }; }],
        ["no served spawn", async () => { const { s } = await fresh({ served: false }); return { s, request: s.request }; }],
        ["a name-only parent", async () => {
          const upper = r.parent();
          const mid = grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: ["spawn", "run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${upper.actor}`,
            lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
          const s = await r.start(mid, { target: { capabilities: ["run"], role: undefined, allowSubscribe: ["general"], allowPublish: ["general"], subscribe: ["general"] } });
          return { s, request: s.request };
        }],
        ["a parent regranted after the observed spawn", async () => {
          const { parent, s } = await fresh();
          grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
          return { s, request: s.request };
        }],
      ];
      await inner("D6", cases.length, cases.map(([what, make]): [string, () => Promise<void>] => [`${what} is refused with no claim, consume or row, and a CommitRefusal body`, async () => {
        const { s, request } = await make(), uid = mintLifecycleUid(), res = await r.door(commitBody(r, request, uid));
        refusedByWrite(res);
        matchesCommitRefusal(res);
        await untouched(r, s, uid);
      }]));
    } },
    { id: "D6-ungranted", label: "through the door: a commit whose manager actor holds no interactive grant is refused 403 with code permission-denied and the attempt state, every step of the call false, and nothing claimed, consumed or written", run: async () => {
      const { s, uid } = await fresh();
      const verified = await r.door({ owner: r.owner, request: s.request });
      precondition(verified.status === 200 && verified.body.authorized === true, `the manager actor was not granted before the revoke: ${verified.status} ${JSON.stringify(verified.body.error)}`);
      precondition(revokeActor(r.dir, r.owner, s.request.actor), "the manager actor's grant was not removed");
      const res = await r.door(commitBody(r, s.request, uid)).finally(() => {
        grantActor(r.dir, { owner: r.owner, actor: s.request.actor, scope: [...PARENT_SCOPE, "supervise"], allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      });
      await inner("D6-ungranted", 4, [
        ["the door answers 403 with code permission-denied", () => must(res.status === 403 && res.body.code === "permission-denied", `answered ${res.status} ${JSON.stringify(res.body)}`)],
        ["the body carries the attempt state, every step of this call false", () => nothingTaken(res)],
        ["the body is a CommitRefusal: error, code and state, and nothing else", () => matchesCommitRefusal(res)],
        ["nothing is claimed, consumed or written", async () => { await untouched(r, s, uid); }],
      ]);
    } },
    { id: "D7a", label: "through the door: an issued spawn remains attested after commit; its exact replay keeps the row and does not consume again", run: async () => {
      const { s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      await verifyCommittedStart(r, s, uid);
      const before = r.rowBytes(s.actor), log: string[] = [];
      const replay = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      await inner("D7a", 4, [
        ["the replay is answered 200 and committed", () => answered(replay)],
        ["the answer says wrote false", () => must(replay.body.wrote === false, `wrote=${JSON.stringify(replay.body.wrote)}`)],
        ["the answer is the same row at the same uid, byte for byte", () => must(replay.body.lifecycleUid === uid && r.rowBytes(s.actor) === before, "another uid, or the row changed")],
        ["there is no second consume", () => must(!log.includes("consumed"), "a consumed put was made")],
      ]);
    } },
    { id: "D7b", label: "through the door: each field of the attempt receipt changed one at a time holds: the replay is refused, the row is byte for byte and nothing is consumed again. The fields: the lifecycle uid, the token digest, the instance, the manager lifecycle and the final grant", run: async () => {
      const { s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      const before = r.rowBytes(s.actor);
      const changed: Array<[string, () => Promise<DoorAnswer>]> = [
        ["the lifecycle uid", () => r.door(commitBody(r, s.request, mintLifecycleUid()))],
        ["the token digest", () => r.door(commitBody(r, r.requestFor(s.actor, newActorToken().tokenHash, s.subject), uid))],
        ["the instance", () => r.door(commitBody(r, r.requestFor(s.actor, s.tokenHash, s.subject, undefined, { instanceId: mintLifecycleUid() }), uid))],
        ["the manager lifecycle", () => r.door(commitBody(r, r.requestFor(s.actor, s.tokenHash, s.subject, undefined, { managerLifecycleUid: mintLifecycleUid() }), uid))],
        ["the final grant", () => r.door(commitBody(r, s.request, uid, { allowPublish: ["general"] }))],
      ];
      await inner("D7b", changed.length, changed.map(([what, ask]): [string, () => Promise<void>] => [`a changed ${what} holds`, async () => {
        const answer = await ask();
        refusedByWrite(answer);
        must(r.rowBytes(s.actor) === before && answer.body.wrote !== true, "the row changed, or the replay was answered as a write");
      }]));
    } },
    { id: "D7c", label: "through the door: a replay whose proof no longer verifies is refused, and the row is untouched: a registration proof that does not match, and a parent regranted since the write", run: async () => {
      const { parent, s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      const before = r.rowBytes(s.actor);
      const badProof = await r.door(commitBody(r, { ...s.request, registrationProof: `sha256:${"f".repeat(64)}` }, uid));
      grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      const regranted = await r.door(commitBody(r, s.request, uid));
      await inner("D7c", 2, [
        ["a replay with a proof that does not match is refused and the row is untouched", () => { refusedByWrite(badProof); must(r.rowBytes(s.actor) === before, "the row changed"); }],
        ["a replay after the parent was regranted is refused and the row is untouched", () => { refusedByWrite(regranted); must(r.rowBytes(s.actor) === before && regranted.body.wrote !== true, "the row changed, or it was answered as a write"); }],
      ]);
    } },
    { id: "D7d", label: "through the door: a subject that matches with no receipt, a row written by the ordinary path, holds and is never adopted: the row stays byte for byte and gains no edge", run: async () => {
      const { parent, s, uid } = await fresh();
      grantManagedActor(r.dir, { owner: r.owner, actor: s.actor, scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${parent.actor}`,
        lifecycleUid: uid, tokenHash: s.tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const before = r.rowBytes(s.actor), res = await r.door(commitBody(r, s.request, uid));
      await inner("D7d", 3, [
        ["the commit is refused, not answered", () => refusedByWrite(res)],
        ["the ordinary row is byte for byte", () => must(r.rowBytes(s.actor) === before, "the row changed")],
        ["it is not adopted: no edge, and the handoff is not consumed", async () => must(findManagedActor(r.dir, r.owner, s.actor)?.originalDelegation === undefined && !await childHandoffWasConsumed(r.handoffs, r.space, s.subject), "the row gained an edge, or the handoff was consumed")],
      ]);
    } },
    { id: "D11b", label: "through the door: after a D2 write the occurrence's pin file is deleted, the state a crash between the two file writes leaves; a same-uid retry removes only this occurrence's row and answers 409 conflict: every step of the call is false, found.rowHeld is true, no step outside found is unknown; the uid stays burned, nothing is consumed again, no row at any uid, every other row and pin byte for byte", run: async () => {
      const parent = r.parent(), s = await r.start(parent), other = await r.start(parent), uid = mintLifecycleUid();
      answered(await r.door(commitBody(r, other.request, mintLifecycleUid())));
      answered(await r.door(commitBody(r, s.request, uid)));
      const otherRow = findManagedActor(r.dir, r.owner, other.actor)!;
      const neighbour = { row: r.rowBytes(other.actor), pin: captureGrantOccurrence(r.dir, { owner: r.owner, actor: other.actor, uid: otherRow.lifecycleUid! }) };
      const claimed = await reservationBytes(r, uid), log: string[] = [];
      rmSync(pinFile(r, s.actor), { force: true });
      precondition(captureGrantOccurrence(r.dir, { owner: r.owner, actor: s.actor, uid }) === undefined, "the pin was not removed");
      const retry = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      const state = stateOf(retry), found = state?.found as Record<string, unknown> | undefined;
      await inner("D11b", 10, [
        ["the retry answers 409 with code conflict", () => must(retry.status === 409 && retry.body.code === "conflict", `answered ${retry.status} ${JSON.stringify(retry.body.code)} ${JSON.stringify(retry.body.error)}`)],
        ["every step of this call is false", () => must(state !== undefined && callSteps.every(step => state[step] === false), JSON.stringify(state))],
        ["found.rowHeld is true", () => must(found?.rowHeld === true, JSON.stringify(found))],
        ["no step outside found is unknown", () => must(state !== undefined && callSteps.every(step => state[step] !== "unknown"), JSON.stringify(state))],
        ["this occurrence's row is removed", () => must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "the row is still there")],
        ["the uid stays burned and unchanged", async () => must(claimed !== undefined && await reservationBytes(r, uid) === claimed, "the claim changed or is gone")],
        ["nothing is consumed a second time", () => must(!log.includes("consumed"), "a consumed put was made")],
        ["no row at any uid for the actor", () => must(findManagedActor(r.dir, r.owner, s.actor) === undefined && retry.body.wrote !== true, "a row exists, or wrote true")],
        ["every other row and pin is byte for byte", () => must(r.rowBytes(other.actor) === neighbour.row && same(captureGrantOccurrence(r.dir, { owner: r.owner, actor: other.actor, uid: otherRow.lifecycleUid! }), neighbour.pin), "another row or pin changed")],
        ["the body is a CommitRefusal: error, code and state, and nothing else", () => matchesCommitRefusal(retry)],
      ]);
    } },
    { id: "D11b-regranted", label: "through the door: after a D2 write the occurrence's pin file is deleted and the parent is regranted, then a same-uid retry still removes only this occurrence's row and answers the terminal 409 conflict of D11b: every step of the call false, found.rowHeld true, no step outside found unknown; the row is absent afterwards, the uid stays burned, nothing is consumed again, and the body is a CommitRefusal", run: async () => {
      const { parent, s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      const claimed = await reservationBytes(r, uid), log: string[] = [];
      rmSync(pinFile(r, s.actor), { force: true });
      precondition(captureGrantOccurrence(r.dir, { owner: r.owner, actor: s.actor, uid }) === undefined, "the pin was not removed");
      grantActor(r.dir, { owner: r.owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      const retry = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      const state = stateOf(retry), found = state?.found as Record<string, unknown> | undefined;
      await inner("D11b-regranted", 8, [
        ["the retry answers 409 with code conflict, not a refusal for the regranted parent", () => must(retry.status === 409 && retry.body.code === "conflict", `answered ${retry.status} ${JSON.stringify(retry.body.code)} ${JSON.stringify(retry.body.error)}`)],
        ["every step of this call is false", () => must(state !== undefined && callSteps.every(step => state[step] === false), JSON.stringify(state))],
        ["found.rowHeld is true", () => must(found?.rowHeld === true, JSON.stringify(found))],
        ["no step outside found is unknown", () => must(state !== undefined && callSteps.every(step => state[step] !== "unknown"), JSON.stringify(state))],
        ["this occurrence's row is absent afterwards", () => must(findManagedActor(r.dir, r.owner, s.actor) === undefined, "the row is still there, so the actor is stranded")],
        ["the uid stays burned and unchanged", async () => must(claimed !== undefined && await reservationBytes(r, uid) === claimed, "the claim changed or is gone")],
        ["nothing is consumed a second time", () => must(!log.includes("consumed") && retry.body.wrote !== true, "a consumed put was made, or wrote true")],
        ["the body is a CommitRefusal: error, code and state, and nothing else", () => matchesCommitRefusal(retry)],
      ]);
    } },
    { id: "D11a-nokv", label: "through the door: a commit on a plane that holds no child handoff store is refused 503 with code unavailable and the attempt state, every step of the call false, and nothing claimed, consumed or written", run: async () => {
      const { s, uid } = await fresh();
      const res = await r.door(commitBody(r, s.request, uid), {}, { noHandoffKv: true });
      await inner("D11a-nokv", 4, [
        ["the door answers 503 with code unavailable", () => must(res.status === 503 && res.body.code === "unavailable", `answered ${res.status} ${JSON.stringify(res.body)}`)],
        ["the body carries the attempt state, every step of this call false", () => nothingTaken(res)],
        ["the body is a CommitRefusal: error, code and state, and nothing else", () => matchesCommitRefusal(res)],
        ["nothing is claimed, consumed or written", async () => { await untouched(r, s, uid); }],
      ]);
    } },
    { id: "D9-types", label: "through the door: a narrower whose values have the wrong type is a 400 before anything is read or written: a capability list that is a string, a role that is a number, a subscribe, allowSubscribe or allowPublish that is not a list of strings, and an event restriction that is not false", run: async () => {
      const cases: Array<[string, unknown]> = [
        ["capabilities as a string", { capabilities: "run" }], ["role as a number", { role: 5 }], ["subscribe as a string", { subscribe: "general" }],
        ["allowSubscribe holding a number", { allowSubscribe: [1] }], ["allowPublish as an object", { allowPublish: { general: true } }], ["eventPayloads true", { eventPayloads: true }],
      ];
      await inner("D9-types", cases.length, cases.map(([what, narrower]): [string, () => Promise<void>] => [`${what} is a 400 with nothing claimed, consumed or written`, async () => {
        const { s, uid } = await fresh(), res = await r.door(commitBody(r, s.request, uid, narrower));
        must(res.status === 400, `answered ${res.status} ${JSON.stringify(res.body)}`);
        matchesResponseSchema(res);
        await untouched(r, s, uid);
      }]));
    } },
    { id: "D4-schema", label: "host.openapi.json says what the door answers for a refused commit: CommitRefusal allows no property beyond error, code and state, and the verify operation's 400, 403, 409, 412 and 503 answers are either Error without state or CommitRefusal", run: async () => {
      const oneOf = { oneOf: [{ ...refOf("Error"), not: { required: ["state"] } }, refOf("CommitRefusal")] };
      await inner("D4-schema", 6, [
        ["CommitRefusal allows no property beyond error, code and state", () => must(at("components", "schemas", "CommitRefusal", "additionalProperties") === false, JSON.stringify(at("components", "schemas", "CommitRefusal", "additionalProperties")))],
        ...[400, 403, 409, 412, 503].map((status): [string, () => void] => [`the ${status} answer is either Error without state or CommitRefusal`, () => {
          must(same(responseSchema(status), oneOf), JSON.stringify(responseSchema(status)));
          const validate = responseValidator(status);
          must(validate({ error: "fixture" }), `the ${status} schema rejected a plain error`);
          must(!validate({ code: "fixture" }), `the ${status} schema accepted a body without error`);
          must(!validate({ error: "fixture", code: "conflict", state: {} }), `the ${status} schema accepted a body with malformed state`);
        }]),
      ]);
    } },
    { id: "D11c", label: "through the door: a second retry after D11b answers 409 conflict, every step of the call is false, found.rowHeld is false, and nothing changes", run: async () => {
      const { s, uid } = await fresh();
      answered(await r.door(commitBody(r, s.request, uid)));
      rmSync(pinFile(r, s.actor), { force: true });
      await r.door(commitBody(r, s.request, uid));
      const claimed = await reservationBytes(r, uid), log: string[] = [], rows = r.rowBytes(s.actor);
      const second = await r.door(commitBody(r, s.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) });
      const state = stateOf(second), found = state?.found as Record<string, unknown> | undefined;
      await inner("D11c", 6, [
        ["the second retry answers 409 with code conflict", () => must(second.status === 409 && second.body.code === "conflict", `answered ${second.status} ${JSON.stringify(second.body.code)} ${JSON.stringify(second.body.error)}`)],
        ["every step of this call is false", () => must(state !== undefined && callSteps.every(step => state[step] === false), JSON.stringify(state))],
        ["found.rowHeld is false", () => must(found?.rowHeld === false, JSON.stringify(found))],
        ["the uid stays burned and nothing is consumed", async () => must(await reservationBytes(r, uid) === claimed && !log.includes("consumed"), "the claim changed or a consumed put was made")],
        ["no row at any uid", () => must(findManagedActor(r.dir, r.owner, s.actor) === undefined && r.rowBytes(s.actor) === rows, "a row appeared")],
        ["the answer is never wrote true", () => must(second.body.wrote !== true, "wrote true")],
      ]);
    } },
    { id: "D11a-status", label: "through the door: a commit refusal with code unavailable, a claim that does not complete, answers 503 and carries the attempt state, which does not call the claim unclaimed", run: async () => {
      const { s, uid } = await fresh();
      const claim = async (): Promise<"won" | "burned"> => { throw new Error("rig: the claim did not complete"); };
      const res = await r.door(commitBody(r, s.request, uid), { claimUid: claim });
      const state = stateOf(res);
      await inner("D11a-status", 4, [
        ["the door answers 503", () => must(res.status === 503, `answered ${res.status} ${JSON.stringify(res.body.error)}`)],
        ["the body carries code unavailable", () => must(res.body.code === "unavailable", JSON.stringify(res.body.code))],
        ["the body carries the attempt state", () => must(state !== undefined && "found" in state, JSON.stringify(res.body))],
        ["the state says whether the uid is claimed is unknown, and nothing is consumed or written", () => must(state?.uidClaimed === "unknown" && state.handoffConsumed === false && state.rowWritten === false, JSON.stringify(state))],
      ]);
    } },
    { id: "D16", label: "through the door: two commits racing for one uid: one wins, the other is refused, and the handoff is consumed once", run: async () => {
      const p = r.parent(), a = await r.start(p), b = await r.start(p), uid = mintLifecycleUid(), log: string[] = [];
      const [x, y] = await Promise.all([r.door(commitBody(r, a.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) }), r.door(commitBody(r, b.request, uid), { parentHandoffKv: recordingKv(r.handoffs, log) })]);
      const won = [x, y].filter(res => res.status === 200 && res.body.committed === true);
      await inner("D16", 4, [
        ["exactly one commit wins", () => must(won.length === 1, `${won.length} won: ${x.status}, ${y.status}`)],
        ["the other is refused", () => must([x, y].filter(res => res.status >= 400 && res.status !== 400).length === 1, `${x.status}, ${y.status}`)],
        ["exactly one row is written", () => must([a, b].filter(s => findManagedActor(r.dir, r.owner, s.actor) !== undefined).length === 1, "not exactly one row")],
        ["the handoff is consumed once", () => must(log.filter(step => step === "consumed").length === 1, `consume puts: ${log.filter(step => step === "consumed").length}`)],
      ]);
    } },
    { id: "D17", label: "through the door: attested follows a recorded issued spawn or run start with a current parent proof; verification writes nothing", run: async () => {
      let claims = 0;
      const log: string[] = [], over = { parentHandoffKv: recordingKv(r.handoffs, log), claimUid: async () => { claims++; return "burned" as const; } };
      const ask = (s: Started, request: Started["request"] = s.request) => r.door({ owner: r.owner, request }, over);
      const proven = await fresh(), noSpawn = await fresh({ served: false });
      const upper = r.parent();
      const mid = grantManagedActor(r.dir, { owner: r.owner, actor: r.name(), scope: ["spawn", "run"], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${r.owner}.${upper.actor}`,
        lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "remote-manager", instanceId: INSTANCE } });
      const nameOnly = await r.start(mid, { target: { capabilities: ["run"], role: undefined, allowSubscribe: ["general"], allowPublish: ["general"], subscribe: ["general"] } });
      const regranted = await fresh();
      grantActor(r.dir, { owner: r.owner, actor: regranted.parent.actor, lifecycleUid: regranted.parent.lifecycleUid, scope: PARENT_SCOPE, allowSubscribe: PARENT_ACL, allowPublish: PARENT_ACL });
      const runParent = r.parent(), runAdmission = r.admitRun(runParent);
      const run = r.startRun(runAdmission);
      const missingAdmission = r.admitRun(runParent, { association: false }), missing = r.startRun(missingAdmission);
      const missingSpawn = await r.start(runParent, { association: false });
      const unreadableAdmission = r.admitRun(runParent), unreadable = r.startRun(unreadableAdmission);
      const unreadableSpawn = await r.start(runParent);
      for (const [family, key] of [["run", runParentAdmissionKey(unreadableAdmission)], ["spawn", unreadableSpawn.subject]])
        writeFileSync(join(r.dir, "parent-evidence", `${family}.${contractDigest([r.space, key]).slice(7)}.json`), "{");
      const replacedParent = r.parent(), replaced = r.startRun(r.admitRun(replacedParent));
      grantActor(r.dir, replacedParent);
      const wrongRun = { ...run.request, spawn: { served: run.subject, runId: missingAdmission.runId } };
      const answers = { proven: await ask(proven.s), noSpawn: await ask(noSpawn.s), nameOnly: await ask(nameOnly), regranted: await ask(regranted.s),
        run: await ask(run), replaced: await ask(replaced), wrongRun: await ask(run, wrongRun) };
      const noKv = await fresh(), noKvAnswer = await r.door({ owner: r.owner, request: noKv.s.request }, over, { noHandoffKv: true });
      const tight = await fresh({ association: false });
      const tightCaller = { owner: r.owner, actor: tight.parent.actor, uid: tight.parent.lifecycleUid! };
      recordParentAdmission(r.dir, r.space, "spawn", tight.s.subject, { ...captureGrantOccurrence(r.dir, tightCaller)!, ceiling: { scope: ["run"], allowSubscribe: ["general"], allowPublish: ["general"] } });
      const tightAnswer = await ask(tight.s);
      await inner("D17", 11, [
        ["attested is true with an issued-spawn proof", () => must(answers.proven.status === 200 && answers.proven.body.attested === true, `${answers.proven.status} attested=${JSON.stringify(answers.proven.body.attested)}`)],
        ["attested is false for a name-only parent", () => must(answers.nameOnly.status === 200 && answers.nameOnly.body.attested === false, `${answers.nameOnly.status} attested=${JSON.stringify(answers.nameOnly.body.attested)}`)],
        ["attested is false for a parent regranted after the spawn", () => must(answers.regranted.status === 200 && answers.regranted.body.attested === false, `${answers.regranted.status} attested=${JSON.stringify(answers.regranted.body.attested)}`)],
        ["attested is true for a served run with a current recorded parent", () => must(answers.run.status === 200 && answers.run.body.attested === true && answers.run.body.parent === `${r.owner}.${runParent.actor}`, JSON.stringify(answers.run))],
        ["attested is false after the run's starter was granted again", () => must(answers.replaced.status === 200 && answers.replaced.body.attested === false, JSON.stringify(answers.replaced))],
        ["naming another run does not attest the observed spawn", () => must(answers.wrongRun.status === 403 && answers.wrongRun.body.attested !== true, JSON.stringify(answers.wrongRun))],
        ["both kinds give attested false for a missing or unreadable parent record", async () => {
          for (const helper of [missing, missingSpawn, unreadable, unreadableSpawn]) {
            const answer = await ask(helper);
            must(answer.status === 200 && answer.body.attested === false, JSON.stringify(answer));
          }
        }],
        ["attested is false with no spawn", () => must(answers.noSpawn.status === 200 && answers.noSpawn.body.attested === false, `${answers.noSpawn.status} attested=${JSON.stringify(answers.noSpawn.body.attested)}`)],
        ["attested is false when the plane holds no child handoff store, so the commit could not succeed", () => must(noKvAnswer.status === 200 && noKvAnswer.body.attested === false, `${noKvAnswer.status} attested=${JSON.stringify(noKvAnswer.body.attested)}`)],
        ["attested is false when the recorded admission ceiling is narrower than the request, so the commit would refuse", () => must(tightAnswer.status === 200 && tightAnswer.body.attested === false, `${tightAnswer.status} attested=${JSON.stringify(tightAnswer.body.attested)}`)],
        ["computing it writes nothing: no row, no claim, and the handoff is neither prepared nor admitted nor consumed", async () => {
          for (const s of [proven.s, noSpawn.s, nameOnly, regranted.s, run, missing, missingSpawn, unreadable, unreadableSpawn, replaced, noKv.s, tight.s]) {
            must(findManagedActor(r.dir, r.owner, s.actor) === undefined && !await childHandoffWasConsumed(r.handoffs, r.space, s.subject), `${s.actor} has a row or a consumed handoff`);
          }
          must(log.length === 0 && claims === 0, `handoff puts: ${log.join(", ")}; claim calls: ${claims}`);
        }],
      ]);
      for (const helper of [missing, missingSpawn, unreadable, unreadableSpawn, replaced]) {
        const uid = mintLifecycleUid();
        const answer = await r.door(commitBody(r, helper.request, uid), over);
        refusedByWrite(answer, 412);
        must(answer.body.code === "failed-precondition" && log.length === 0 && claims === 0, JSON.stringify(answer));
        await untouched(r, helper, uid);
      }
    } },
  ];
}
