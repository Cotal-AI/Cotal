/**
 * FULL-STACK AUTH RESTART-SUCCEEDS smoke (control-surface P2 item 3, slice 3c fold) — the deferred
 * "AUTH mesh + delivery daemon restart SUCCEEDS" assertion the manager-service smoke could only
 * cover as its LOUD no-daemon refusal.
 *
 * A REAL JWT-auth broker (system account) + the shipped delivery-admin eviction rail, booted by the
 * shared `bootDeliveryDaemon` fixture: `CotalEndpoint.handleDeliveryAdmin` executing core's
 * `evictDeniedPrincipal(s)WithCreds` over the two scoped $SYS creds. A Manager registers, accepts +
 * terminates a goal under epoch 0, then RESTARTS in the same workspace root. On an AUTH mesh the
 * registration barrier's PHASE 2 must VERIFY-EVICT the superseded serve family before the epoch
 * advances — so the restart drives the manager → `ctl.delivery-admin` → real eviction chain end to
 * end and SUCCEEDS: same logical instanceId, an ADVANCED process epoch.
 *
 * RETARGETED, along with `manager-restart-fence`, whose inverted pair this suite carries at 3c. It
 * used to assert that the predecessor's terminal was FENCED — invisible to the current-epoch reader
 * — under the epoch-scoped subject `…result.<execEpoch>`. That subject is gone: §13.2 reserved subjects reserves a
 * flat `…result` leaf, and the assertion was wrong: a verified eviction kills the predecessor, but
 * it does not retract what the predecessor already durably committed, and the pre-restart fact is
 * usually the real outcome rather than a corpse's guess. It now asserts the opposite and stronger
 * thing — the terminal SURVIVES the evicting restart, and the successor's contradictory second
 * terminal loses the create-only CAS.
 *
 * The takeover also revokes the predecessor's three persisted keys at the broker (SPEC 13.1): its credentials are
 * refused afterwards, the successor's connect, each takeover raises the entries, a start refuses before the freeze
 * when the running server enforces a cutoff it cannot wait past, and an unanswered publication refuses the start.
 *
 * Run: pnpm smoke:manager-restart-live   (needs nats-server + node on PATH; boots its own JWT broker)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionContext, EpCaller, ParsedEpRequest } from "@cotal-ai/core";
import { connect } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { workspaceSecretStore } from "@cotal-ai/workspace";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
process.env.COTAL_HOME = join(dir, "home");
const {
  isReachable, createSpaceAuth, serverConfig, setupSpaceStreams, mintCreds, newIdentity,
  mintLifecycleUid, DEV_OWNER, accountRevocations, credsClaims, mintMembershipObserverCreds, standaloneConnectOpts,
  epAuthBucket, epgateKey, parseEndpointGate, epcredRowKey, parseLedgerRow, addAccountRevocations, reconcileSpaceMemoryBuckets,
  bindGoal, createGoal, commitGoalResult, readGoalResult, goalRefOf,
} = await import("@cotal-ai/core");
const { authDir, getSpaceAuth, saveSpaceAuth, recordMesh, retainSystemSigningSeed, membershipObserverCredsKey, revokeUserKeysAtBroker, spaceSegment, readAppliedClaim, replaceSpaceAccountAuth, writeAppliedClaim,
  recordSingleUseKey, singleUseKeyKey, REVOCATION_PRUNE_MARGIN_SEC } = await import("@cotal-ai/workspace");
const { Manager } = await import("../src/manager.js");
const { MANAGER_ENDPOINT } = await import("../src/manager-service-contract.js");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};

const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const SPACE = `mgrrestart-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(SPACE);
const workspaceRoot = join(dir, "ws");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(workspaceRoot), auth);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));

const caller: EpCaller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
const reqFor = (goalId: string): ParsedEpRequest =>
  ({ plane: "request", route: "one", endpoint: MANAGER_ENDPOINT, command: "spawn", caller, id: goalId } as unknown as ParsedEpRequest);

type MgrPriv = {
  managerInstanceId: string;
  goalWriterComponent: { goalWriter?: { ctx: ActionContext }; goalWriterCreds?: string; goalWriterIdentity?: { id: string } };
  servePlane: { serviceServe?: { grant: { epoch: number; instanceId: string }; creds?: string; identity: { id: string } }; sessionLedgerCreds?: string; sessionLedgerIdentity?: { id: string } };
};
const tryConnect = (creds: string): Promise<"accepted" | "refused"> =>
  connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false, maxReconnectAttempts: 0 })
    .then(async (c) => { await c.close(); return "accepted" as const; }, () => "refused" as const);
/** The manager gate's row and revision, read over a one-shot executor. */
const readManagerGate = async (instanceId: string) => {
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: MANAGER_ENDPOINT, instanceId } }), tls: false }), maxReconnectAttempts: 0 });
  try {
    const key = epgateKey(MANAGER_ENDPOINT, instanceId);
    const entry = await (await new Kvm(nc).open(epAuthBucket(SPACE))).get(key);
    return entry?.operation === "PUT" ? { revision: entry.revision, state: parseEndpointGate(entry.value, key).state } : undefined;
  } finally { await nc.close(); }
};
/** One ledger row of the manager family, by credential id. */
const readFamilyRow = async (instanceId: string, credentialId: string) => {
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: MANAGER_ENDPOINT, instanceId } }), tls: false }), maxReconnectAttempts: 0 });
  try {
    const key = epcredRowKey(MANAGER_ENDPOINT, instanceId, credentialId);
    const entry = await (await new Kvm(nc).open(epAuthBucket(SPACE))).get(key);
    return entry?.operation === "PUT" ? parseLedgerRow(entry.value, key) : undefined;
  } finally { await nc.close(); }
};
const standing = (m: MgrPriv) => [m.servePlane.serviceServe!.creds!, m.goalWriterComponent.goalWriterCreds!, m.servePlane.sessionLedgerCreds!];
const kids: ReturnType<typeof spawn>[] = [];
let releaseBroker: (() => void) | undefined;
let mgr: InstanceType<typeof Manager> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
try {
  const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  kids.push(srv);
  releaseBroker = teardownOnSignal(srv, dir);
  let up = false;
  for (let i = 0; i < 60; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`auth nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space: SPACE, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  recordMesh({ space: SPACE, server: SERVERS, root: workspaceRoot, mode: "auth", ts: new Date().toISOString() });
  // As `cotal up` leaves a root: the system seed retained and the membership observer stored, so a takeover's
  // broker step can sign and prove the single server.
  const store = workspaceSecretStore(workspaceRoot);
  await retainSystemSigningSeed(store, auth);
  await store.put(membershipObserverCredsKey(SPACE, { injected: false, root: workspaceRoot }), await mintMembershipObserverCreds(auth, newIdentity()));

  // ── the shipped delivery-admin rail (lease held and renewed, both eviction verbs served) ──
  let evictCalls = 0;
  delivery = await bootDeliveryDaemon({
    space: SPACE, servers: SERVERS, auth, reloadStoreIdentity: workspaceSecretStore(workspaceRoot).identity,
    onEvict: () => { evictCalls++; },
  });

  // ── incarnation 1 (epoch 0) ──
  mgr = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  await mgr.start();
  const M1 = mgr as unknown as MgrPriv;
  const iid1 = M1.managerInstanceId;
  const epoch1 = M1.servePlane.serviceServe!.grant.epoch;
  check("incarnation 1 registered its persisted instanceId at epoch 0 (a FIRST registration on AUTH)",
    M1.servePlane.serviceServe!.grant.instanceId === iid1 && epoch1 === 0, { iid1, epoch1 });
  check("cell 2f: a first start publishes no revocation for this Manager's keys",
    Object.keys(accountRevocations((await getSpaceAuth(store, SPACE))!.account.jwt)).length === 0);

  // A goal ACCEPTED under epoch 0 and terminated by incarnation 1 before it dies — the legitimate
  // pre-restart winner, whose survival across a REAL auth restart is what this leg proves.
  const gw1 = M1.goalWriterComponent.goalWriter!.ctx;
  const ref1 = goalRefOf(reqFor("g-pre-restart"), "g-pre-restart");
  await bindGoal(gw1, ref1, "fp-pre-restart");
  await createGoal(gw1, ref1, {
    fingerprint: "fp-pre-restart", command: "spawn", caller: { id: `${caller.owner}.${caller.actor}`, lifecycleUid: caller.uid },
    requestId: "g-pre-restart", sourceSeq: 0, acceptedAt: 1_000_000, readinessDeadlineMs: 30_000,
    acceptedEpoch: epoch1,
  });
  await commitGoalResult(gw1, {
    ref: ref1, now: 1_000_001, cause: "complete", state: "failed",
    data: { by: "pre-restart" }, committer: { instanceId: iid1, epoch: epoch1 },
  });
  check("incarnation 1 sees the terminal it committed under its own accepted epoch", (await readGoalResult(gw1, ref1))?.state === "failed");

  // ── the AUTH restart: PHASE-2 verify-evicts the superseded serve family via the delivery daemon ──
  const predecessor = standing(M1);
  await mgr.stop();
  mgr = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  await mgr.start(); // this SUCCEEDS only because the delivery-admin eviction responder answered
  const M2 = mgr as unknown as MgrPriv;
  // Cell 1: the predecessor's three standing credentials are revoked at the broker, not only in the ledger.
  const revoked = accountRevocations((await getSpaceAuth(store, SPACE))!.account.jwt);
  const keys = [M2.servePlane.serviceServe!.identity.id, M2.goalWriterComponent.goalWriterIdentity!.id, M2.servePlane.sessionLedgerIdentity!.id];
  const fresh = await Promise.all(predecessor.map(tryConnect));
  check("cell 1: a fresh connect with each of the predecessor's serve, goal-writer and session-ledger credentials is refused",
    fresh.every((r) => r === "refused") && keys.every((k) => revoked[k] !== undefined), { fresh, revoked: keys.map((k) => revoked[k]) });
  await wait(3000);
  check("cell 1: they stay refused after the takeover (+3 s)", (await Promise.all(predecessor.map(tryConnect))).every((r) => r === "refused"));
  // Cell 2u: the successor's credentials, on the same persisted keys, postdate the cutoff and connect.
  const successor = standing(M2);
  check("cell 2u: every successor credential was minted after its key's cutoff (iat > E) and connects",
    successor.every((c) => credsClaims(c).iat! > revoked[credsClaims(c).sub!]!) && (await Promise.all(successor.map(tryConnect))).every((r) => r === "accepted"),
    successor.map((c) => ({ iat: credsClaims(c).iat, e: revoked[credsClaims(c).sub!] })));
  const iid2 = M2.managerInstanceId;
  const epoch2 = M2.servePlane.serviceServe!.grant.epoch;

  check("the AUTH restart SUCCEEDED — it drove the delivery-admin eviction responder", evictCalls >= 1, { evictCalls });
  check("the restart PRESERVED the logical instanceId (persisted, not a fresh mint)", iid2 === iid1, { iid1, iid2 });
  check("the restart ADVANCED the process epoch through the §13.1 gate (superseding the predecessor)",
    epoch2 > epoch1 && M2.servePlane.serviceServe!.grant.instanceId === iid1, { epoch1, epoch2 });

  // TERMINAL SURVIVAL on a real AUTH+daemon restart. A verified eviction kills the PREDECESSOR; it
  // does not retract what the predecessor already durably committed. So the pre-restart fact stands
  // and the successor cannot overwrite it — one goal, one terminal subject, first fact wins.
  const gw2 = M2.goalWriterComponent.goalWriter!.ctx;
  const survived = await readGoalResult(gw2, ref1);
  check("the pre-restart terminal SURVIVES the evicting restart and is what the restarted incarnation reads",
    survived?.state === "failed" && (survived?.data as { by?: string })?.by === "pre-restart", survived);
  const second = await commitGoalResult(gw2, {
    ref: ref1, now: 1_000_002, cause: "complete", state: "succeeded",
    data: { by: "successor" }, committer: { instanceId: iid1, epoch: epoch2 },
  });
  check("the successor's CONTRADICTORY second terminal loses the create-only CAS and reads back the winner",
    second.won === false && second.fact.state === "failed" && (second.fact.data as { by?: string })?.by === "pre-restart",
    { won: second.won, fact: second.fact });

  // Cells 7 and 8 (session part): a per-session credential minted through the Manager's own session seam is keyed,
  // recorded single-use, and revoked at its expiry by the next takeover; an already-spent one gets no entry.
  const sessionSeam = (m: unknown) => (m as { servePlane: { sessionServingCredentials(): {
    mint(grant: unknown): Promise<{ id: string; creds: string; exp: number }>;
    observeGate(endpoint: string, instanceId: string): Promise<unknown>;
    stage(grant: unknown, cred: unknown, pin: unknown): Promise<void>;
  } } }).servePlane.sessionServingCredentials();
  const openSession = async (m: unknown, exp: number) => {
    const seam = sessionSeam(m);
    const grant = { endpoint: MANAGER_ENDPOINT, sessionId: mintLifecycleUid(), serving: { instanceId: iid1, epoch: (m as MgrPriv).servePlane.serviceServe!.grant.epoch }, exp };
    const cred = await seam.mint(grant);
    await seam.stage(grant, cred, await seam.observeGate(MANAGER_ENDPOINT, iid1));
    return cred;
  };
  const sessionCred = await openSession(mgr, Date.now() + 3600_000);
  const sessionKey = credsClaims(sessionCred.creds).sub!;
  const sessionRow = await readFamilyRow(iid1, sessionCred.id);
  const record = await store.get(singleUseKeyKey(SPACE, sessionKey));
  check("cell 8: the per-session row carries its key and the JWT's iat, and the key is recorded single-use",
    sessionRow?.credentialKey === sessionKey && sessionRow.iat === credsClaims(sessionCred.creds).iat && record !== undefined, { sessionRow, record });
  const sessionConn = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: sessionCred.creds, tls: false }), maxReconnectAttempts: -1, reconnectTimeWait: 200 });
  // A short session whose single-use record already reads as spent: the next takeover publishes no entry for it.
  const spentCred = await openSession(mgr, Date.now() + 300_000);
  const spentKey = credsClaims(spentCred.creds).sub!;
  await recordSingleUseKey(store, SPACE, spentKey, Math.floor(Date.now() / 1000) - REVOCATION_PRUNE_MARGIN_SEC - 60);
  await mgr.stop();
  mgr = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  await mgr.start();
  const afterSessions = accountRevocations((await getSpaceAuth(store, SPACE))!.account.jwt);
  for (let t = 0; t < 5_000 && !sessionConn.isClosed(); t += 100) await wait(100);
  check("cell 7: the takeover revokes the session key at its expiry and closes its connection; a fresh connect is refused",
    (afterSessions[sessionKey] ?? 0) >= credsClaims(sessionCred.creds).exp! && sessionConn.isClosed() && (await tryConnect(sessionCred.creds)) === "refused",
    { at: afterSessions[sessionKey], exp: credsClaims(sessionCred.creds).exp });
  check("cell 7: a single-use key already spent gets no entry", afterSessions[spentKey] === undefined, afterSessions[spentKey]);

  // Cell 3: two more takeovers raise the three entries each time, and the claim never holds more for them.
  const claimBefore = accountRevocations((await getSpaceAuth(store, SPACE))!.account.jwt);
  let last = keys.map((k) => claimBefore[k]!);
  const entriesBefore = Object.keys(claimBefore).length;
  for (let i = 0; i < 2; i++) {
    const before = standing(mgr as unknown as MgrPriv);
    await mgr.stop();
    mgr = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
    await mgr.start();
    const now = accountRevocations((await getSpaceAuth(store, SPACE))!.account.jwt);
    const raised = keys.map((k) => now[k]!);
    check(`cell 3: takeover ${i + 2} raised each persisted key's entry and refuses its predecessor's credentials`,
      raised.every((at, j) => at >= last[j]!) && raised.some((at, j) => at > last[j]!) && (await Promise.all(before.map(tryConnect))).every((r) => r === "refused"),
      { last, raised });
    check(`cell 3: after takeover ${i + 2} the claim holds exactly the three standing entries for this Manager`,
      Object.keys(now).filter((k) => keys.includes(k)).length === 3, Object.keys(now).length);
    last = raised;
  }
  // Cell 7b (bounded form): restarts with no new sessions add no entries, so the claim does not grow with restarts.
  check("cell 7b: two more takeovers add no entries to the account claim",
    Object.keys(accountRevocations((await getSpaceAuth(store, SPACE))!.account.jwt)).length === entriesBefore, entriesBefore);

  // Cell 2c(b): an operator's saved entry on the serve key, slightly later than the stored one and not pushed. A seeded
  // start's own takeover pushes the saved claim carrying it, records it, and mints the serve credential past it.
  const serveKey = keys[0]!;
  const saveEntry = async (at: number) => {
    const saved = (await getSpaceAuth(store, SPACE))!;
    await replaceSpaceAccountAuth(store, { space: SPACE, account: { ...saved.account, jwt: await addAccountRevocations(saved.operator.seed, saved.account.jwt, [{ key: serveKey, at, raise: true }]) } });
  };
  const serveCredsOf = (m: unknown) => (m as MgrPriv).servePlane.serviceServe!.creds!;
  await mgr.stop();
  mgr = undefined;
  const operatorAt = Math.floor(Date.now() / 1000) + 2;
  await saveEntry(operatorAt);
  mgr = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  await mgr.start();
  const appliedB = accountRevocations((await readAppliedClaim(store, SPACE))!.accountJwt)[serveKey]!;
  check("cell 2c(b): a seeded start's takeover pushes the saved operator entry, records it, and mints the serve credential past it",
    appliedB >= operatorAt && credsClaims(serveCredsOf(mgr)).iat! > appliedB && (await tryConnect(serveCredsOf(mgr))) === "accepted",
    { operatorAt, appliedB, iat: credsClaims(serveCredsOf(mgr)).iat });

  // Cell 2c(c): the broker restarts and nothing is pushed since, so the applied record names the old server.
  const restartBroker = async () => {
    await delivery?.stop();
    delivery = undefined;
    const old = kids.pop()!;
    if (old.exitCode === null && old.signalCode === null) { old.kill("SIGTERM"); await new Promise((r) => old.once("exit", r)); }
    releaseBroker?.();
    // The new run loads the saved claim, as `cotal up` renders it.
    writeFileSync(join(dir, "server.conf"), serverConfig(auth, [(await getSpaceAuth(store, SPACE))!], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
    const next = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
    kids.push(next);
    releaseBroker = teardownOnSignal(next, dir);
    for (let i = 0; i < 60 && !(await isReachable(SERVERS)); i++) await wait(200);
    // The Memory-backed presence and membership buckets are lost with the broker run; `cotal up` recreates them the same way.
    await reconcileSpaceMemoryBuckets({ servers: SERVERS, space: SPACE, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    delivery = await bootDeliveryDaemon({ space: SPACE, servers: SERVERS, auth, reloadStoreIdentity: store.identity, onEvict: () => { evictCalls++; } });
  };
  const currentRun = async () => {
    const c = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "delivery"), tls: false }) });
    try { return c.info!.server_id; } finally { await c.close(); }
  };
  await mgr.stop();
  mgr = undefined;
  await restartBroker();
  const recordedRun = (await readAppliedClaim(store, SPACE))!.serverId;
  const nearAt = Math.floor(Date.now() / 1000) + 1;
  await saveEntry(nearAt);
  mgr = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  await mgr.start();
  check("cell 2c(c): after a broker restart with no push since, a saved entry about a second ahead is waited past and the start completes",
    recordedRun !== (await currentRun()) && credsClaims(serveCredsOf(mgr)).iat! > nearAt && (await tryConnect(serveCredsOf(mgr))) === "accepted",
    { recordedRun, nearAt, iat: credsClaims(serveCredsOf(mgr)).iat });

  // Cell 6, answered: a note on this broker run whose push key and server the applied record carries is cleared, and
  // the start proceeds. It runs before any cutoff ahead of now is put on the serve key, so this start can mint that
  // key. The unanswered half runs last: its refusal comes after the gate freeze and leaves the gate frozen for
  // reconciliation, which this suite's delivery fixture cannot heal (it wires no liveness oracle).
  await mgr.stop();
  mgr = undefined;
  const currentRunId = await currentRun();
  const notePath = join(authDir(workspaceRoot), `${spaceSegment(SPACE)}.claims-unconfirmed.json`);
  const answeredKey = newIdentity().id;
  writeFileSync(notePath, JSON.stringify({ v: 1, serverId: currentRunId, servers: SERVERS, pushKey: answeredKey, at: new Date().toISOString() }));
  const claimNow = (await getSpaceAuth(store, SPACE))!.account.jwt;
  await writeAppliedClaim(store, SPACE, { accountJwt: claimNow, serverId: currentRunId, pushKey: answeredKey });
  mgr = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  const answeredStart = await mgr.start().then(() => "started", (e: Error) => e.message);
  check("cell 6: a note the applied record answers is cleared, and the start proceeds",
    answeredStart === "started" && JSON.parse(readFileSync(notePath, "utf8")) === null, answeredStart);

  // A saved entry 10 minutes ahead, saved before the broker restarted (so the new run enforces it), with no push since:
  // the start's step skips it and logs why, nothing is published, and the start does not wait for it.
  await mgr.stop();
  mgr = undefined;
  await saveEntry(Math.floor(Date.now() / 1000) + 600);
  await restartBroker();
  const recordBefore = (await readAppliedClaim(store, SPACE))!;
  const logged: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  const startedAt = Date.now();
  const far = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  const farOutcome = await far.start().then(() => "started", (e: Error) => e.message);
  const farMs = Date.now() - startedAt;
  await far.stop().catch(() => {});
  console.error = consoleError;
  const recordAfter = (await readAppliedClaim(store, SPACE))!;
  check("cell 2c(c): a saved entry 10 minutes ahead is not waited on: the step skips it and logs why, and publishes nothing",
    farMs < 120_000 && logged.some((l) => /may not have applied \(broker restarted since the last applied claim\)/.test(l))
      && recordAfter.pushKey === recordBefore.pushKey && !logged.some((l) => /manager startup: waiting/.test(l)),
    { farMs, farOutcome, skip: logged.filter((l) => /may not have applied|waiting/.test(l)) });

  // Cell 2h: the running server applied a cutoff 10 minutes ahead on the serve key. The start refuses before the
  // freeze, naming when it can run, and changes nothing.
  const ahead = Math.floor(Date.now() / 1000) + 600;
  const observerCreds = (await store.get(membershipObserverCredsKey(SPACE, { injected: false, root: workspaceRoot })))!;
  const target = { space: SPACE, servers: SERVERS, store, observerCreds, log: () => {} };
  await revokeUserKeysAtBroker(target, [{ key: serveKey, at: ahead, raise: true }]);
  const gateBefore = await readManagerGate(iid1);
  const refused = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  const named = await refused.start().then(() => "started", (e: Error) => e.message);
  await refused.stop().catch(() => {});
  const gateAfter = await readManagerGate(iid1);
  check("cell 2h: the start refuses before the freeze, naming the time it can run and that nothing was changed",
    /cannot start until/.test(named) && /Nothing was changed/.test(named) && gateAfter?.revision === gateBefore?.revision && gateAfter?.state === "open",
    { named, gateBefore, gateAfter });

  // Cell 6, unanswered: a note on this broker run that no applied record answers refuses the start, naming it.
  const runId = await currentRun();
  writeFileSync(notePath, JSON.stringify({ v: 1, serverId: runId, servers: SERVERS, pushKey: newIdentity().id, at: new Date().toISOString() }));
  const noted = new Manager({ space: SPACE, servers: SERVERS, runtime: "pty", workspaceRoot });
  const notedError = await noted.start().then(() => "started", (e: Error) => e.message);
  await noted.stop().catch(() => {});
  check("cell 6: an unanswered publication on this broker run refuses the start, naming it", /never answered/.test(notedError), notedError);

  const EXPECTED = 25;
  check(`every cell ran (${EXPECTED} before the sentinel)`, pass + fail === EXPECTED, { pass, fail });
} finally {
  await mgr?.stop().catch(() => {});
  await delivery?.stop().catch(() => {});
  for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* best effort */ } }
  // The scratch tree goes too. Its absence here is the defect: this suite passed, said so, and
  // left one directory behind on every green run — reproduced by count, not inferred. The pause
  // is the one `_boot-broker` uses: removing the tree while the broker is still flushing
  // JetStream state leaves files behind it recreates, so the directory survives its own removal.
  await wait(200);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker?.(); // last: ownership is held until this teardown has actually finished
}

console.log(`\n${fail === 0 ? "AUTH RESTART-SUCCEEDS (full-stack) SMOKE OK ✅" : "AUTH RESTART-SUCCEEDS SMOKE FAILED"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
