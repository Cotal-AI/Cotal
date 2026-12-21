/** Signerless first-run admission on a real broker: a registered manager forwards the served v1
 *  run-start subject; the host resolves the REAL issued store and writes the admission itself. */
import { createServer } from "node:http";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  agentIdentityKey, admissionBucket, canonicalJson, contractDigest, createEndpointStreams, createSpaceAuth, epAuthBucket, epgateKey, epRequestSubject, EpEnvelopeError, ensureAdmissionStore, ensureAuthorityStores, ensureIssuedStores, issuanceGateKey, issuedBucket, mintAgentUid, mintGeneration,
  mintLifecycleUid, newIdentity, openIssuedStore, readRunAdmission, remoteManagerActors, type EpCaller, type IssuedSourceRef, type RunStarter,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { deriveOwnerForIdpSubject, grantActor, revokeActor, openAuthAuthorityPlane, handleManagerServiceAuthority, type ManagerServiceAuthorityCtx } from "../src/index.js";
import { admitRemoteRun } from "../src/manager-authority.js";
import { bindAgentLinkIncarnation, commitAgentLinkAtRootMint, readAgentLinkJournal, reserveAgentLinkJournal } from "../src/agent-link-authority.js";
import { finalizeAgentMint, stageAgentMint } from "../src/credential-ledger.js";
import { activateLifecycle, openLifecycleRegistry, registryStores, setCurrentRootCredential } from "../src/lifecycle-registry.js";
import { loadActorLedger } from "../src/ledger.js";
import { resolveRunStarter, runStarterOf } from "../src/run-starter.js";
import { remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";
import { pickFreePort } from "./_free-port.js";

let fail = 0, checks = 0;
const c = (name: string, ok: boolean, detail?: unknown) => { checks++; if (ok) console.log(`  ✓ ${name}`); else { fail++; console.log(`  ✗ FAIL: ${name}`, detail ?? ""); } };
const outcome = (p: Promise<unknown>) => p.then(() => "admitted", (e: Error) => `refused: ${e.message}`);

const SPACE = "u_admission-test";
const OWNER = "local";
const ACCOUNT = `A${"A".repeat(55)}`;
const SECRET = "suite-proof-secret";
const PORT = await pickFreePort();
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
// The deployment's control-line floor (SPEC 13.12): the host's issuer credential carries every
// served subject it observes, and its CONNECT outgrows the broker default of 4096.
writeFileSync(join(sd, "server.conf"), `
port: ${PORT}
listen: 127.0.0.1:${PORT}
max_control_line: 65536
jetstream { store_dir: ${JSON.stringify(sd)} }
`);
const broker = spawn("nats-server", ["-c", join(sd, "server.conf")], { stdio: "ignore" });
const release = teardownOnSignal(broker, sd);
try {
  const servers = `nats://127.0.0.1:${PORT}`;
  await awaitBrokerReady(() => connect({ servers }).then((n) => n.close().then(() => true), () => false), { servers, attempts: 50, delayMs: 100 });
  const nc = await connect({ servers: `nats://127.0.0.1:${PORT}` });
  const jsm = await jetstreamManager(nc);
  const kvm = new Kvm(nc);
  await ensureIssuedStores(jsm, kvm, SPACE);
  await ensureAdmissionStore(jsm, kvm, SPACE);
  const issued = openIssuedStore(await kvm.open(issuedBucket(SPACE)), jsm, SPACE);
  const admissions = await kvm.open(admissionBucket(SPACE));

  const instanceId = mintLifecycleUid();
  const lifecycleUid = mintLifecycleUid();
  const identities = { supervisor: { id: newIdentity().id }, executor: { id: newIdentity().id }, serve: { id: newIdentity().id }, goalWriter: { id: newIdentity().id }, sessionLedger: { id: newIdentity().id } };
  const gate = { state: "open" as const, principal: `${OWNER}.${remoteManagerActors(instanceId).serve}`, processEpoch: 3, registrationRevision: 7 };
  const base = { v: 1, kind: "manager-run-admission", space: SPACE, actor: "cli", instanceId, managerLifecycleUid: lifecycleUid, accountPublicKey: ACCOUNT, processEpoch: 3, identities } as const;
  const proof = remoteManagerCurrentRegistrationProof(SECRET, OWNER, base, gate);

  const liveKeys = new Set<string>(["gate-a"]);
  const source: IssuedSourceRef = { space: SPACE, bucket: "cotal_lifecycle_admit", key: "gate-a" };
  async function issue(actor: string, publish: "run-start" | "none", sources: IssuedSourceRef[] = [source], uid = mintLifecycleUid()) {
    const ref = { space: SPACE, owner: OWNER, actor, uid, generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800) };
    const allow = publish === "none" ? { mode: "none" } as const : { mode: "patterns", patterns: [`cotal.${SPACE}.ep.v1.inst.manager.*.run-start.${OWNER}.${actor}.>`] } as const;
    const prepared = await issued.stage({ version: 1, ref, sources, permissions: { publish: { allow, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } }, ...(sources.length ? {} : { expiresAt: Math.floor(Date.now() / 1000) + 600 }) });
    await issued.release(prepared, async () => {});
    return ref;
  }
  const subjectFor = (caller: { owner: string; actor: string; uid: string; generation?: string }, over: { space?: string; command?: string; instance?: string } = {}) =>
    epRequestSubject(over.space ?? SPACE, { route: { mode: "inst", instanceId: over.instance ?? instanceId }, endpoint: "manager", command: over.command ?? "run-start", caller: caller as never, nonce: "n".repeat(24) });
  const runId = () => `run-${Buffer.from(mintGeneration(Math.floor(Date.now() / 1000) + 172_800).slice(8, 24)).toString("hex").slice(0, 32)}`;
  // These cells call the host function directly, as if every forwarded subject was published;
  // the HTTP section below publishes each one the host observes.
  const takeObserved = async () => ({ operation: { command: "run-start" as const }, envelope: { class: "ephemeral" as const, op: { endpoint: "manager", command: "run-start" } } });
  const noStarter = async () => undefined;
  const admit = (run: { runId: string; subject: string }, over: Record<string, unknown> = {}, gateOver: Partial<typeof gate> | null = {},
    starterOf: Parameters<typeof admitRemoteRun>[0]["starterOf"] = noStarter) => admitRemoteRun({
    request: { ...base, requestId: `req-${run.runId}`, registrationProof: proof, run, ...over },
    owner: OWNER, space: SPACE, accountPublicKey: ACCOUNT, proofSecret: SECRET, endpoint: "manager",
    observeManagerGate: async () => gateOver === null ? null : { ...gate, ...gateOver },
    issued, sourceIsLive: async (s) => liveKeys.has(s.key), takeObserved, admissions, delegationOf: () => undefined, starterOf,
  });
  const absent = async (id: string) => (await admissions.get(`admission.v1.manager.${id}`)) === null;

  // Positive: a real issued generation admits and the written record carries ITS evidence ceiling.
  const alice = await issue("alice", "run-start");
  const okRun = runId();
  const okSubject = subjectFor(alice);
  const result = await admitRemoteRun({
    request: { ...base, requestId: `req-${okRun}`, registrationProof: proof, run: { runId: okRun, subject: okSubject } },
    owner: OWNER, space: SPACE, accountPublicKey: ACCOUNT, proofSecret: SECRET, endpoint: "manager",
    observeManagerGate: async () => gate, issued, sourceIsLive: async (s) => liveKeys.has(s.key), takeObserved, admissions, delegationOf: () => undefined, starterOf: noStarter,
  }).catch((e: Error) => e);
  const view = await readRunAdmission(jsm, SPACE, "manager", okRun).catch((e: Error) => e);
  c("a registered manager's forwarded v1 run-start admits under the caller's real issued generation",
    !(result instanceof Error) && !(view instanceof Error) && view.admission.provenance.kind === "issued" &&
    view.admission.provenance.ref.generation === alice.generation && view.admission.caller.actor === "alice" &&
    view.admission.ceiling.publish.allow.mode === "patterns" && view.admission.instanceId === instanceId, { result, view });
  const retry = await admit({ runId: okRun, subject: okSubject }).catch((e: Error) => e);
  c("an exact retry returns the written admission unchanged",
    !(retry instanceof Error) && !(result instanceof Error) && retry.revision === result.revision && retry.admission.admittedAt === result.admission.admittedAt, retry);
  const bob = await issue("bob", "run-start");
  const hijack = await outcome(admit({ runId: okRun, subject: subjectFor(bob) }));
  const still = await readRunAdmission(jsm, SPACE, "manager", okRun);
  c("a retry naming another caller cannot alter an already written admission",
    hijack.includes("already admitted for another caller") && still.admission.caller.actor === "alice", hijack);

  const aliceAgain = await issue("alice", "run-start", [source], alice.uid);
  const regen = await outcome(admit({ runId: okRun, subject: subjectFor(aliceAgain) }));
  c("a retry under another generation of the same actor cannot alter the written admission",
    regen.includes("already admitted for another caller") && (await readRunAdmission(jsm, SPACE, "manager", okRun)).admission.provenance.kind === "issued", regen);
  // Forged generation: never issued.
  const forged = runId();
  const f = await outcome(admit({ runId: forged, subject: subjectFor({ ...alice, generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800) }) }));
  c("a forged (never issued) generation refuses and writes nothing", f.startsWith("refused") && await absent(forged), f);
  // Legacy subject: no generation.
  const legacy = runId();
  const l = await outcome(admit({ runId: legacy, subject: subjectFor({ owner: OWNER, actor: "alice", uid: alice.uid }) }));
  c("a legacy-rail (unbound) caller refuses before any write", l.includes("issued caller") && await absent(legacy), l);
  // Revoked generation.
  const carol = await issue("carol", "run-start");
  await issued.retire(carol);
  const revoked = runId();
  const rv = await outcome(admit({ runId: revoked, subject: subjectFor(carol) }));
  c("a revoked generation refuses and writes nothing", rv.includes("revoked") && await absent(revoked), rv);
  // Stale source.
  const dave = await issue("dave", "run-start", [{ ...source, key: "gate-d" }]);
  const stale = runId();
  const st = await outcome(admit({ runId: stale, subject: subjectFor(dave) }));
  c("a generation whose source is no longer live refuses", st.includes("no longer live") && await absent(stale), st);
  // Ceiling does not permit run-start.
  const erin = await issue("erin", "none");
  const narrow = runId();
  const nr = await outcome(admit({ runId: narrow, subject: subjectFor(erin) }));
  c("an issued ceiling that does not permit this run-start subject refuses", nr.includes("does not permit") && await absent(narrow), nr);
  // Foreign space / instance / command subjects.
  const fs = runId();
  const foreignSpace = await outcome(admit({ runId: fs, subject: subjectFor(alice, { space: "other" }) }));
  c("a subject of another space refuses", foreignSpace.startsWith("refused") && await absent(fs), foreignSpace);
  const fi = runId();
  const foreignInst = await outcome(admit({ runId: fi, subject: subjectFor(alice, { instance: mintLifecycleUid() }) }));
  c("a subject addressed to another manager instance refuses", foreignInst.includes("instance") && await absent(fi), foreignInst);
  const fc = runId();
  const otherCmd = await outcome(admit({ runId: fc, subject: subjectFor(alice, { command: "run-resume" }) }));
  c("a subject of another command refuses", otherCmd.includes("run-start") && await absent(fc), otherCmd);
  // Registration mismatches refuse before any write.
  const reg = runId();
  const run = { runId: reg, subject: subjectFor(alice) };
  const acct = await outcome(admit(run, { accountPublicKey: `A${"B".repeat(55)}` }));
  const epoch = await outcome(admit(run, { processEpoch: 2 }));
  const noGate = await outcome(admit(run, {}, null));
  const foreignOwner = await outcome(admit(run, {}, { principal: `other.${remoteManagerActors(instanceId).serve}` }));
  const badProof = await outcome(admit(run, { registrationProof: `sha256:${"0".repeat(64)}` }));
  const ceilingField = await outcome(admit(run, { ceiling: { publish: { allow: { mode: "all" }, deny: [] } } }));
  c("account, stale epoch, missing gate, foreign owner, bad proof and a caller-supplied ceiling all refuse before any write",
    acct.includes("space and account") && epoch.includes("stale") && noGate.includes("no current open manager gate") &&
    foreignOwner.includes("not serve principal") && badProof.includes("proof does not match") && ceilingField.includes("unknown field ceiling") && await absent(reg),
    { acct, epoch, noGate, foreignOwner, badProof, ceilingField });

  // ---------- Section 1b: the run starter writer, dormant behind the link switch ----------
  const starterChecksBefore = checks;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const person = (sub: string) => deriveOwnerForIdpSubject("run-starter-secret-32-bytes-long!!", "https://idp.example/starter", sub);
  const personA = person("a"), personB = person("b");
  const ledgerDir = mkdtempSync(join(tmpdir(), "cotal-starter-ledger-"));
  const registryAt = async (space: string, switchRow?: unknown) => {
    await createEndpointStreams(jsm, kvm, space);
    const opened = await openLifecycleRegistry(nc, space);
    if (switchRow !== undefined) await registryStores(opened).authKv.put("agentlink.enable", enc.encode(JSON.stringify(switchRow)));
    return opened;
  };
  const lreg = await registryAt("run-starter");
  const { authKv } = registryStores(lreg);
  const managerInstance = "fixture-manager";
  let named = 0;
  const lifecycle = async (): Promise<EpCaller> => {
    const actor = `starter${named++}`;
    const { mapping: { lifecycleUid } } = await activateLifecycle(lreg, { owner: personA, actor, managerInstance });
    return { owner: personA, actor, uid: lifecycleUid };
  };
  const interactiveRow = (caller: EpCaller, owner = caller.owner, uid = caller.uid) =>
    grantActor(ledgerDir, { owner, actor: caller.actor, scope: ["supervise"], allowSubscribe: [">"], allowPublish: [">"], lifecycleUid: uid });
  const plan = (caller: EpCaller, agentUid: string) => {
    const operationId = randomBytes(16).toString("hex");
    const target = { space: lreg.space, agentUid, operationId, owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid };
    const authorization = { kind: "owner" as const, principalRef: "fixture-installation", requestDigest: contractDigest(target), proofDigest: contractDigest(["fixture-proof", operationId]) };
    const custody = { incarnation: mintLifecycleUid(), custodianId: "fixture-custodian", managerInstance, originalDelegation: { kind: "independent" as const } };
    return { target, authorization, custody, journal: { ...target, authorization, custody, expectedIdentityRevision: 0, linkSeq: 1 } };
  };
  // A binding the authority wrote, with its journal bound.
  const bound = async (caller: EpCaller, agentUid: string) => {
    const p = plan(caller, agentUid);
    await reserveAgentLinkJournal(lreg, p.journal);
    await bindAgentLinkIncarnation(lreg, p.target, p.authorization.proofDigest, p.custody);
    return p;
  };
  // A binding row written by hand, over a journal that is still reserved or none at all.
  const bindingRow = (caller: EpCaller, agentUid: string, over: Record<string, unknown> = {}) => {
    const p = plan(caller, agentUid);
    return authKv.create(`agentlinkbinding.${caller.uid}`, enc.encode(canonicalJson({ v: 1, ...p.target, ...over, custody: p.custody, reservationRevision: 1 })));
  };
  const record = (caller: EpCaller, agentUid: string, over: Record<string, unknown> = {}) => ({
    v: 1, agentUid, owner: caller.owner, state: "active", linkSeq: 1,
    current: { lifecycleUid: caller.uid, actor: caller.actor, linkedAt: Date.now(), via: "owner" }, createdAt: Date.now(), ...over,
  });
  const putRecord = (agentUid: string, value: unknown) => authKv.put(agentIdentityKey(agentUid), enc.encode(canonicalJson(value)));
  const outcome1 = (p: Promise<RunStarter | undefined>) => p.then(
    (s) => s === undefined ? "none" : `${s.kind}:${s.id}`,
    (e: unknown) => e instanceof EpEnvelopeError ? `refused ${e.code}` : `error ${String(e)}`);
  const resolve = (caller: EpCaller, dir = ledgerDir, reader?: Parameters<typeof resolveRunStarter>[3]) => outcome1(resolveRunStarter(lreg, dir, caller, reader));

  // An identity record names the lifecycle: active gives the agent whatever the caller's ledger row, revoked omits.
  const activeCaller = await lifecycle(), activeAgent = mintAgentUid();
  await bound(activeCaller, activeAgent); interactiveRow(activeCaller);
  await putRecord(activeAgent, record(activeCaller, activeAgent));
  c("an active record that names the lifecycle gives the agent, beside a live interactive row", await resolve(activeCaller) === `agent:${activeAgent}`);
  await putRecord(activeAgent, record(activeCaller, activeAgent, { state: "revoked", revokedAt: Date.now() }));
  c("the same record revoked omits starter and does not fall to the person", await resolve(activeCaller) === "none");

  // The shipped link commit's record gives the agent. A record whose winner row is absent gives it too, not the person.
  const committedCaller = await lifecycle(), committedAgent = mintAgentUid();
  const committed = await bound(committedCaller, committedAgent); interactiveRow(committedCaller);
  const rootId = mintLifecycleUid();
  await finalizeAgentMint(lreg, await stageAgentMint(lreg, { lifecycleUid: committedCaller.uid, credentialId: rootId, holderPrincipal: `${committedCaller.owner}.${committedCaller.actor}`, sourceChain: ["root"], exp: Date.now() + 60_000 }));
  await setCurrentRootCredential(lreg, { owner: committedCaller.owner, actor: committedCaller.actor, lifecycleUid: committedCaller.uid, credentialId: rootId });
  await commitAgentLinkAtRootMint(lreg, { owner: committedCaller.owner, actor: committedCaller.actor, lifecycleUid: committedCaller.uid }, Date.now());
  c("a record committed by the link commit, winner present, gives the agent",
    (await authKv.get(`agentlinkwinner.${committedAgent}`)) !== null && (await readAgentLinkJournal(lreg, committed.target))?.row.stage === "release-prepared" &&
    await resolve(committedCaller) === `agent:${committedAgent}`);
  const crashCaller = await lifecycle(), crashAgent = mintAgentUid();
  await bound(crashCaller, crashAgent); interactiveRow(crashCaller);
  await putRecord(crashAgent, record(crashCaller, crashAgent));
  c("a record that names the lifecycle while its winner row is absent gives the agent, not the person",
    (await authKv.get(`agentlinkwinner.${crashAgent}`)) === null && await resolve(crashCaller) === `agent:${crashAgent}`);

  // A binding whose journal is still reserved names no lifecycle until a record does.
  const reservedCaller = await lifecycle(), reservedAgent = mintAgentUid();
  const reserved = plan(reservedCaller, reservedAgent);
  await reserveAgentLinkJournal(lreg, reserved.journal);
  await authKv.create(`agentlinkbinding.${reservedCaller.uid}`, enc.encode(canonicalJson({ v: 1, ...reserved.target, custody: reserved.custody, reservationRevision: 1 })));
  interactiveRow(reservedCaller);
  c("a binding over a still reserved journal, with no record and a live interactive row, gives the person",
    (await readAgentLinkJournal(lreg, reserved.target))?.row.stage === "reserved" && await resolve(reservedCaller) === `person:${personA}`);
  await putRecord(reservedAgent, record(reservedCaller, reservedAgent));
  c("the same binding with an active record that names the lifecycle gives the agent", await resolve(reservedCaller) === `agent:${reservedAgent}`);

  // No binding: the ledger rows of this lifecycle UID decide, never an alias or another lifecycle's row.
  const personCaller = await lifecycle();
  interactiveRow(personCaller);
  c("none names the lifecycle and a live interactive row of it gives its owner as the person", await resolve(personCaller) === `person:${personA}`);
  revokeActor(ledgerDir, personCaller.owner, personCaller.actor);
  c("the same lifecycle with that row revoked omits starter", await resolve(personCaller) === "none");
  const aliasCaller = await lifecycle();
  interactiveRow(aliasCaller, aliasCaller.owner, mintLifecycleUid());
  c("a row of the same alias under another lifecycle UID is never read", await resolve(aliasCaller) === "none");
  interactiveRow(aliasCaller);
  c("the same alias row under the caller's lifecycle UID gives the person", await resolve(aliasCaller) === `person:${personA}`);
  const twoCaller = await lifecycle();
  interactiveRow(twoCaller); interactiveRow({ ...twoCaller, actor: `${twoCaller.actor}b` }, personB, twoCaller.uid);
  c("two person keys that own live rows of one lifecycle UID refuse as unavailable, one owner being the control above", await resolve(twoCaller) === "refused unavailable");

  // A record that appears after the ledger read refuses the admission; the same read without it gives the person.
  const lateCaller = await lifecycle(), lateAgent = mintAgentUid(), steadyCaller = await lifecycle();
  await bound(lateCaller, lateAgent); interactiveRow(lateCaller);
  await bound(steadyCaller, mintAgentUid()); interactiveRow(steadyCaller);
  const readThen = (after?: () => Promise<unknown>) => async (dir: string) => { const rows = loadActorLedger(dir); await after?.(); return rows; };
  c("a record that appears on the identity re-read refuses as unavailable",
    await resolve(lateCaller, ledgerDir, readThen(() => putRecord(lateAgent, record(lateCaller, lateAgent)))) === "refused unavailable");
  c("the same read with no record appearing gives the person", await resolve(steadyCaller, ledgerDir, readThen()) === `person:${personA}`);

  // A record that names another lifecycle, or none, falls to the ledger; one that names this lifecycle for another owner or actor is damaged.
  const otherCaller = await lifecycle(), otherAgent = mintAgentUid();
  await bound(otherCaller, otherAgent); interactiveRow(otherCaller);
  await putRecord(otherAgent, record(otherCaller, otherAgent, { current: { lifecycleUid: mintLifecycleUid(), actor: otherCaller.actor, linkedAt: Date.now(), via: "owner" } }));
  c("a record that names another lifecycle names none here, so the live interactive row gives the person", await resolve(otherCaller) === `person:${personA}`);
  await putRecord(otherAgent, record(otherCaller, otherAgent, { owner: personB }));
  const wrongOwner = await resolve(otherCaller);
  await putRecord(otherAgent, record(otherCaller, otherAgent, { current: { lifecycleUid: otherCaller.uid, actor: "someoneelse", linkedAt: Date.now(), via: "owner" } }));
  const wrongActor = await resolve(otherCaller);
  await putRecord(otherAgent, record(otherCaller, otherAgent));
  c("a record that names the lifecycle for another owner or another actor refuses as unavailable, the matching record giving the agent",
    wrongOwner === "refused unavailable" && wrongActor === "refused unavailable" && await resolve(otherCaller) === `agent:${otherAgent}`, { wrongOwner, wrongActor });

  // A binding that names another owner, actor or lifecycle, or a damaged row, refuses; the matching binding is the control.
  const matchCaller = await lifecycle(), matchAgent = mintAgentUid();
  await bindingRow(matchCaller, matchAgent); await putRecord(matchAgent, record(matchCaller, matchAgent));
  const mismatches: Record<string, Record<string, unknown>> = { owner: { owner: personB }, actor: { actor: "someoneelse" }, lifecycle: { lifecycleUid: mintLifecycleUid() } };
  const refused: Record<string, string> = {};
  for (const [name, over] of Object.entries(mismatches)) {
    const caller = await lifecycle();
    await bindingRow(caller, mintAgentUid(), over); interactiveRow(caller);
    refused[name] = await resolve(caller);
  }
  c("a binding that names another owner, actor or lifecycle refuses as unavailable, the matching binding giving the agent",
    Object.values(refused).every((r) => r === "refused unavailable") && await resolve(matchCaller) === `agent:${matchAgent}`, refused);
  const damagedCaller = await lifecycle();
  await authKv.create(`agentlinkbinding.${damagedCaller.uid}`, enc.encode("{"));
  const damagedBinding = await resolve(damagedCaller);
  const damagedRecordCaller = await lifecycle(), damagedRecordAgent = mintAgentUid();
  await bound(damagedRecordCaller, damagedRecordAgent); await putRecord(damagedRecordAgent, { v: 1 });
  const damagedRecord = await resolve(damagedRecordCaller);
  await putRecord(damagedRecordAgent, record(damagedRecordCaller, damagedRecordAgent));
  c("a damaged binding or a damaged record refuses as unavailable, the record repaired giving the agent",
    damagedBinding === "refused unavailable" && damagedRecord === "refused unavailable" && await resolve(damagedRecordCaller) === `agent:${damagedRecordAgent}`, { damagedBinding, damagedRecord });

  // A ledger read that throws is unavailable; an absent ledger directory is an empty ledger.
  const brokenDir = mkdtempSync(join(tmpdir(), "cotal-starter-broken-"));
  mkdirSync(join(brokenDir, "actors"));
  writeFileSync(join(brokenDir, "actors", `${personA}.broken.json`), "{");
  const unreadableCaller = await lifecycle();
  c("a ledger row that cannot be read refuses as unavailable, an absent ledger directory being an empty ledger",
    await resolve(unreadableCaller, brokenDir) === "refused unavailable" && await resolve(unreadableCaller, join(brokenDir, "absent")) === "none");

  // A registry read that fails is unavailable, where a healthy registry gives an answer.
  const lost = await registryAt("run-starter-lost");
  await jsm.streams.delete(`KV_${epAuthBucket("run-starter-lost")}`);
  c("a failed identity read refuses as unavailable, a healthy registry answering for the same caller",
    await outcome1(resolveRunStarter(lost, ledgerDir, aliasCaller)) === "refused unavailable" && await resolve(aliasCaller) === `person:${personA}`);

  // The gate reads the switch first. Absent or off, it reads nothing else, so a damaged binding and an unreadable ledger do not matter.
  const off = await registryAt("run-starter-off", { v: 1, enabled: false });
  await registryStores(off).authKv.create(`agentlinkbinding.${damagedCaller.uid}`, enc.encode("{"));
  const gated = (registry: typeof lreg, caller: EpCaller, dir = brokenDir) => outcome1(runStarterOf(registry, dir)(caller));
  c("the switch absent returns no starter and reads nothing else, where resolving the same caller would refuse",
    await gated(lreg, damagedCaller) === "none" && await resolve(damagedCaller, brokenDir) === "refused unavailable");
  c("the switch stored off returns no starter and reads nothing else, a damaged binding in its registry being the control",
    await gated(off, damagedCaller) === "none" && await outcome1(resolveRunStarter(off, brokenDir, damagedCaller)) === "refused unavailable");
  const on = await registryAt("run-starter-on", { v: 1, enabled: true });
  const odd = await registryAt("run-starter-odd", { v: 2, enabled: false });
  const gateRefusals = { enabled: await gated(on, aliasCaller, ledgerDir), unknown: await gated(odd, aliasCaller, ledgerDir), failed: await gated(lost, aliasCaller, ledgerDir) };
  c("a switch that is enabled, of an unknown shape or unreadable refuses as unavailable, the absent switch being the control above",
    Object.values(gateRefusals).every((r) => r === "refused unavailable"), gateRefusals);

  // Both admission literals: the absent switch writes today's bytes, a refusing gate records nothing, a present starter is written.
  const rawAdmission = async (id: string): Promise<Record<string, unknown>> => {
    const found = await admissions.get(`admission.v1.manager.${id}`);
    const parsed: Record<string, unknown> = found ? JSON.parse(dec.decode(found.value)) : {};
    return parsed;
  };
  const todaysKeys = ["admittedAt", "caller", "ceiling", "endpoint", "instanceId", "provenance", "runId", "space", "version"];
  const control = runId(), gatedRun = runId();
  await admit({ runId: control, subject: subjectFor(alice) }, {}, {}, noStarter);
  await admit({ runId: gatedRun, subject: subjectFor(alice) }, {}, {}, runStarterOf(lreg, ledgerDir));
  const shape = async (id: string) => { const { runId: _id, admittedAt: _at, ...rest } = await rawAdmission(id); return rest; };
  const controlKeys = Object.keys(await rawAdmission(control)).sort(), gatedKeys = Object.keys(await rawAdmission(gatedRun)).sort();
  c("the absent switch admits with today's canonical field set and bytes, as an admission with no resolver does",
    controlKeys.join() === todaysKeys.join() && gatedKeys.join() === todaysKeys.join() &&
    canonicalJson(await shape(control)) === canonicalJson(await shape(gatedRun)), { controlKeys, gatedKeys });
  for (const [name, registry] of Object.entries({ enabled: on, unknown: odd, failed: lost })) {
    const refusedRun = runId();
    const result = await outcome(admit({ runId: refusedRun, subject: subjectFor(alice) }, {}, {}, runStarterOf(registry, ledgerDir)));
    c(`a ${name} switch refuses the admission as unavailable and records nothing`, result.includes("The run's starter could not be resolved") && await absent(refusedRun), result);
  }
  const agentRun = runId(), personRun = runId();
  const writtenAgent = mintAgentUid();
  await admit({ runId: agentRun, subject: subjectFor(alice) }, {}, {}, async () => ({ kind: "agent", id: writtenAgent }));
  await admit({ runId: personRun, subject: subjectFor(alice) }, {}, {}, async () => ({ kind: "person", id: personA }));
  const [agentView, personView] = [await readRunAdmission(jsm, SPACE, "manager", agentRun), await readRunAdmission(jsm, SPACE, "manager", personRun)];
  c("a starter the resolver returns is written into the admission, and read back as an agent or a person",
    agentView.admission.starter?.kind === "agent" && agentView.admission.starter.id === writtenAgent &&
    personView.admission.starter?.kind === "person" && personView.admission.starter.id === personA);
  rmSync(ledgerDir, { recursive: true, force: true }); rmSync(brokenDir, { recursive: true, force: true });
  console.log(`  run starter cells checked ${checks - starterChecksBefore}`);

  // ---------- Section 2: Real HTTP / service route integration ----------
  const auth = await createSpaceAuth(SPACE);
  await ensureAuthorityStores(jsm, kvm, SPACE);
  await createEndpointStreams(jsm, kvm, SPACE);

  const authDir = mkdtempSync(join(tmpdir(), "cotal-admit-http-auth-"));
  const idpPair = generateKeyPairSync("ed25519");
  const IDP_ISS = "https://idp.example/admit";
  const ownerSecret = "suite-owner-secret-32-bytes-long!";
  const httpOwner = deriveOwnerForIdpSubject(ownerSecret, IDP_ISS, "human-admit");

  grantActor(authDir, { owner: httpOwner, actor: "cli", scope: ["supervise", "spawn"], allowSubscribe: [">"], allowPublish: [">"] });
  grantActor(authDir, { owner: httpOwner, actor: "nosupervise", scope: ["spawn", "admin"], allowSubscribe: [">"], allowPublish: [">"] });

  const epKv = await kvm.open(epAuthBucket(SPACE));
  const httpInstanceId = mintLifecycleUid();
  const httpLifecycleUid = mintLifecycleUid();
  const httpActors = remoteManagerActors(httpInstanceId);
  const httpGate = { state: "open" as const, principal: `${httpOwner}.${httpActors.serve}`, processEpoch: 3, registrationRevision: 7 };
  await epKv.put(epgateKey("manager", httpInstanceId), new TextEncoder().encode(JSON.stringify({
    ...httpGate, generation: 1, nameAuthorityRevision: 0,
  })));

  const liveUid = mintLifecycleUid();
  const retiredUid = mintLifecycleUid();
  await epKv.put(issuanceGateKey(liveUid), new TextEncoder().encode(JSON.stringify({ lifecycleUid: liveUid, state: "open", generation: 1 })));
  await epKv.put(issuanceGateKey(retiredUid), new TextEncoder().encode(JSON.stringify({ lifecycleUid: retiredUid, state: "retired", generation: 1, op: { opId: mintLifecycleUid(), kind: "retirement" } })));

  const httpSource: IssuedSourceRef = { space: SPACE, bucket: epAuthBucket(SPACE), key: `cred.${liveUid}` };
  const httpStaleSource: IssuedSourceRef = { space: SPACE, bucket: epAuthBucket(SPACE), key: `cred.${retiredUid}` };

  async function issueHttp(actor: string, publish: "run-start" | "none", sources: IssuedSourceRef[] = [httpSource], uid = mintLifecycleUid()) {
    const ref = { space: SPACE, owner: httpOwner, actor, uid, generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800) };
    const allow = publish === "none" ? { mode: "none" } as const : { mode: "patterns", patterns: [`cotal.${SPACE}.ep.v1.inst.manager.*.run-start.${httpOwner}.${actor}.>`] } as const;
    const prepared = await issued.stage({ version: 1, ref, sources, permissions: { publish: { allow, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } }, ...(sources.length ? {} : { expiresAt: Math.floor(Date.now() / 1000) + 600 }) });
    await issued.release(prepared, async () => {});
    return ref;
  }

  const httpAlice = await issueHttp("alice", "run-start");
  const httpDave = await issueHttp("dave", "run-start", [httpStaleSource]);
  const httpCarol = await issueHttp("carol", "run-start");
  await issued.retire(httpCarol);

  const plane = await openAuthAuthorityPlane({
    server: servers,
    space: SPACE,
    dir: authDir,
    identityRoot: authDir,
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    log: () => {},
  });

  const cap = "operator-cap-secret";
  const httpCtx: ManagerServiceAuthorityCtx = {
    space: SPACE,
    dir: authDir,
    ownerSecret,
    bridgeIdp: { issuer: IDP_ISS, audience: IDP_ISS, key: (async () => idpPair.publicKey) as never },
    managerServiceAuthority: plane.issueManagerServiceAuthority,
    maintainRemoteManager: plane.maintainRemoteManager,
    validateRetainedAgent: plane.validateRetainedAgent,
    // This suite runs no callout, so it has no sentinel credentials to enroll with; it sends run kinds only.
    enrollManagedAgent: () => { throw new Error("this suite sends no managed-agent enrollment"); },
    prepareManagedAgentRetirement: plane.prepareManagedAgentRetirement,
    scanManagerGoalIndex: plane.scanManagerGoalIndex,
    authorizeManagerAdmin: plane.authorizeManagerAdmin,
    admitManagerRun: plane.admitManagerRun,
    issueManagerRunAttempt: plane.issueManagerRunAttempt,
    secrets: new Map() as never,
    cap,
    failures: [],
    badCaps: [],
  };
  const httpServer = createServer((req, res) => void handleManagerServiceAuthority(req, res, httpCtx, {
    requireCapability: true,
    refuseViews: false,
    peerKey: () => "127.0.0.1",
    throttled: () => false,
    recordFailure: () => {},
  }));
  await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", () => r()));
  const httpUrl = `http://127.0.0.1:${(httpServer.address() as import("node:net").AddressInfo).port}/manager-service-authority`;

  const idpToken = await new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: "k1" })
    .setSubject("human-admit")
    .setIssuer(IDP_ISS)
    .setAudience(IDP_ISS)
    .setIssuedAt(Math.floor(Date.now() / 1000))
    .setExpirationTime(Math.floor(Date.now() / 1000) + 300)
    .sign(idpPair.privateKey);

  const httpIdentities = { supervisor: { id: newIdentity().id }, executor: { id: newIdentity().id }, serve: { id: newIdentity().id }, goalWriter: { id: newIdentity().id }, sessionLedger: { id: newIdentity().id } };
  const httpBaseReq = {
    v: 1, kind: "manager-run-admission", space: SPACE, actor: "cli", instanceId: httpInstanceId,
    managerLifecycleUid: httpLifecycleUid, accountPublicKey: auth.account.pub, processEpoch: 3, identities: httpIdentities,
  } as const;
  const httpProof = remoteManagerCurrentRegistrationProof(auth.account.signingSeed, httpOwner, httpBaseReq, httpGate);

  const postHttp = async (reqBody: unknown) => {
    const res = await fetch(httpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cap}` },
      body: JSON.stringify({ idpToken, request: reqBody }),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, body: data as Record<string, unknown> };
  };

  const httpSubjectFor = (caller: { owner: string; actor: string; uid: string; generation?: string }, over: { space?: string; command?: string; instance?: string } = {}) =>
    epRequestSubject(over.space ?? SPACE, { route: { mode: "inst", instanceId: over.instance ?? httpInstanceId }, endpoint: "manager", command: over.command ?? "run-start", caller: caller as never, nonce: "n".repeat(24) });
  // The caller's own run-start request, which the issuing host observes before the manager forwards it.
  const publishRunStart = async (caller: { owner: string; actor: string; uid: string; generation?: string }) => {
    const digest = `sha256:${"0".repeat(64)}`;
    nc.publish(httpSubjectFor(caller), JSON.stringify({
      v: 1, id: "n".repeat(24), op: { endpoint: "manager", command: "run-start", inputDigest: digest, outputDigest: digest },
      class: "ephemeral", replyExpected: true, deadlineMs: 5000, args: {}, from: { id: `${caller.owner}.${caller.actor}`, name: caller.actor },
    }));
    await nc.flush();
  };

  // Positive HTTP route check
  const httpOkRun = runId();
  await publishRunStart(httpAlice);
  const httpOkRes = await postHttp({ ...httpBaseReq, requestId: `req-${httpOkRun}`, registrationProof: httpProof, run: { runId: httpOkRun, subject: httpSubjectFor(httpAlice) } });
  const httpOkView = await readRunAdmission(jsm, SPACE, "manager", httpOkRun).catch((e: Error) => e);
  c("HTTP route: a registered manager's forwarded v1 run-start admits and writes the admission record",
    httpOkRes.status === 200 && (httpOkRes.body as { v?: number }).v === 1 && !(httpOkView instanceof Error) &&
    httpOkView.admission.caller.actor === "alice" && httpOkView.admission.instanceId === httpInstanceId, { httpOkRes, httpOkView });
  c("HTTP route: with the link switch absent the written admission carries today's field set and no starter",
    !(httpOkView instanceof Error) && Object.keys(await rawAdmission(httpOkRun)).sort().join() === todaysKeys.join(), httpOkView);

  // Negative HTTP: missing supervise scope
  const nosupProof = remoteManagerCurrentRegistrationProof(auth.account.signingSeed, httpOwner, { ...httpBaseReq, actor: "nosupervise" }, httpGate);
  const nosupRes = await postHttp({ ...httpBaseReq, actor: "nosupervise", requestId: `req-${mintLifecycleUid()}`, registrationProof: nosupProof, run: { runId: runId(), subject: httpSubjectFor(httpAlice) } });
  c("HTTP route: missing supervise scope refuses (403)",
    nosupRes.status === 403 && String(nosupRes.body.error).includes('manager run admission needs scope "supervise"'), nosupRes);

  // Negative HTTP: forged generation
  const forgedHttpRun = runId();
  const forgedCaller = { ...httpAlice, generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800) };
  await publishRunStart(forgedCaller);
  const forgedHttpRes = await postHttp({ ...httpBaseReq, requestId: `req-${forgedHttpRun}`, registrationProof: httpProof, run: { runId: forgedHttpRun, subject: httpSubjectFor(forgedCaller) } });
  c("HTTP route: a forged generation refuses (403)",
    forgedHttpRes.status === 403 && String(forgedHttpRes.body.error).includes("no issued evidence") && await absent(forgedHttpRun), forgedHttpRes);

  // Negative HTTP: stale source
  const staleHttpRun = runId();
  await publishRunStart(httpDave);
  const staleHttpRes = await postHttp({ ...httpBaseReq, requestId: `req-${staleHttpRun}`, registrationProof: httpProof, run: { runId: staleHttpRun, subject: httpSubjectFor(httpDave) } });
  c("HTTP route: a generation whose source is no longer live refuses (403)",
    staleHttpRes.status === 403 && String(staleHttpRes.body.error).includes("no longer live") && await absent(staleHttpRun), staleHttpRes);

  // Negative HTTP: foreign space
  const fsHttpRun = runId();
  const fsHttpRes = await postHttp({ ...httpBaseReq, requestId: `req-${fsHttpRun}`, registrationProof: httpProof, run: { runId: fsHttpRun, subject: httpSubjectFor(httpAlice, { space: "other" }) } });
  c("HTTP route: a subject of another space refuses (403)",
    fsHttpRes.status === 403 && String(fsHttpRes.body.error).includes("served v1 run-start subject") && await absent(fsHttpRun), fsHttpRes);

  // Negative HTTP: foreign manager instance
  const fiHttpRun = runId();
  const fiHttpRes = await postHttp({ ...httpBaseReq, requestId: `req-${fiHttpRun}`, registrationProof: httpProof, run: { runId: fiHttpRun, subject: httpSubjectFor(httpAlice, { instance: mintLifecycleUid() }) } });
  c("HTTP route: a subject addressed to another manager instance refuses (403)",
    fiHttpRes.status === 403 && String(fiHttpRes.body.error).includes("instance") && await absent(fiHttpRun), fiHttpRes);

  // Negative HTTP: revoked generation
  const rvHttpRun = runId();
  await publishRunStart(httpCarol);
  const rvHttpRes = await postHttp({ ...httpBaseReq, requestId: `req-${rvHttpRun}`, registrationProof: httpProof, run: { runId: rvHttpRun, subject: httpSubjectFor(httpCarol) } });
  c("HTTP route: a revoked generation refuses (403)",
    rvHttpRes.status === 403 && String(rvHttpRes.body.error).includes("revoked") && await absent(rvHttpRun), rvHttpRes);

  // Negative HTTP: caller-supplied ceiling field
  const clHttpRun = runId();
  const clHttpRes = await postHttp({ ...httpBaseReq, requestId: `req-${clHttpRun}`, registrationProof: httpProof, ceiling: { publish: { allow: { mode: "all" }, deny: [] } }, run: { runId: clHttpRun, subject: httpSubjectFor(httpAlice) } });
  c("HTTP route: a caller-supplied ceiling field refuses before any write",
    (clHttpRes.status === 400 || clHttpRes.status === 403) && String(clHttpRes.body.error).includes("unknown field ceiling") && await absent(clHttpRun), clHttpRes);

  await new Promise((r) => httpServer.close(r));
  await plane.close();
  rmSync(authDir, { recursive: true, force: true });

  await nc.close();
} finally {
  await killAndAwaitExit(broker);
  rmSync(sd, { recursive: true, force: true });
  release();
}
console.log(fail === 0 ? `remote-run-admission: all cells pass (${checks} checks)` : `remote-run-admission: ${fail} of ${checks} checks FAILED`);
process.exit(fail === 0 ? 0 : 1);
