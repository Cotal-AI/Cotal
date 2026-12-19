/**
 * Does the SHIPPED auth service collect an expired session? Against a real broker, with the real
 * `startAuthService` and the real stores, so the question is whether a session that nobody can close
 * any more stops being authority on its own (SPEC §13.6).
 *
 * Every cell plants its row with the account's own connection and then reads it back through the
 * ledger. A credential the sweep must revoke is a REAL credential-ledger row, written through the
 * shipped writer for its family, so "revoked" is read off that row and not only off the mark the
 * session row carries.
 *
 * Rows are planted under the INSTANCE-SCOPED key, because that is the only key whose row has its
 * ids routed: a bare-key row carries no instance, so the rule binding a row to its own serving
 * instance cannot hold it, and the sweep moves it terminal without revoking anything. One cell
 * plants a bare-key row for exactly that.
 *
 * The second account runs NO auth service. It is the control: the census reads a planted row there
 * while nothing sweeps it, so "the census calls this unsettled" is not a race with the sweep.
 */
import assert from "node:assert/strict";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { Kvm } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  credRowKey, credentialIdOf, epAuthBucket, epcredRowKey, credsFromJwt, MANAGER_ENDPOINT, mintCreds, mintLifecycleUid,
  newIdentity, parseLedgerRow, recordsBucket, serveIssuanceGateKv, sessionsBucket, setupSpaceStreams,
  standaloneConnectOpts,
  type SessionCredentialRef, type SessionLedgerRow, type SessionTerminalState,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { authorityWriterGrants, openAuthorityClient } from "../src/authority-client.js";
import { activateLifecycle, openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { finalizeAgentMint, stageAgentMint } from "../src/credential-ledger.js";
import { kvSessionLedger, openSessionAuthStore, sessionCredentialRevoker } from "../src/session-ledger.js";
import { observeAuthorityQuiescence } from "../src/quiescence-authority.js";
import { startAuthService } from "../src/index.js";
import { sweepSessionStore } from "../src/session-store-sweep.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const { check, finish, passed, failed } = createSuite();
const SWEEP_MS = 400;
const fx = await startHostedAuthFixture("session-sweep", 2, { keepFiles: process.argv.includes("--keep-fixture") });
const swept = fx.accounts[0]!, unswept = fx.accounts[1]!;
let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
const connections: NatsConnection[] = [];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async <T>(read: () => Promise<T> | T, done: (v: T) => boolean): Promise<T> => {
  let value = await read();
  for (let i = 0; i < 60 && !done(value); i++) { await wait(SWEEP_MS); value = await read(); }
  return value;
};
try {
  /** One connection with the account's own rights, for planting rows the way their owners write them. */
  const owned = async (space: string, account: typeof swept): Promise<NatsConnection> => {
    const id = newIdentity(), signer = fromSeed(new TextEncoder().encode(account.auth.account.signingSeed));
    let jwt;
    try { jwt = await encodeUser("session-sweep-fixture", fromPublic(id.id), fromPublic(account.accountPublicKey), {}, { signer, exp: Math.floor(Date.now() / 1000) + 600 }); }
    finally { signer.clear(); }
    const nc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: credsFromJwt(jwt, id), tls: false }), reconnect: false });
    connections.push(nc);
    return nc;
  };

  for (const account of [swept, unswept])
    await setupSpaceStreams({ servers: fx.servers, space: account.space, creds: await mintCreds(account.auth, newIdentity(), "provisioner") });

  const space = swept.space;
  const writer = await owned(space, swept);
  const registry = await openLifecycleRegistry(writer, space);
  const holder = await activateLifecycle(registry, { owner: "local", actor: "worker", managerInstance: "fixture" });
  const uid = holder.mapping.lifecycleUid;
  const sessionsKv = await new Kvm(writer).open(sessionsBucket(space));
  const authKv = await new Kvm(writer).open(epAuthBucket(space));
  const bareLedger = kvSessionLedger(sessionsKv);

  /** A real `epcred.manager.<instanceId>.<credentialId>` row, written through the shipped serve
   *  writer, so a revoke of it is a revoke of the row a mint would have produced. */
  const stageServing = async (instanceId: string, credentialId: string): Promise<void> => {
    await serveIssuanceGateKv(authKv, space, { endpoint: MANAGER_ENDPOINT, instanceId }).stage({
      credentialId, credentialKey: newIdentity().id, holderPrincipal: "local.worker",
      endpoint: MANAGER_ENDPOINT, lifecycleUid: instanceId, sourceChain: ["root"], state: "active",
      exp: Date.now() + 600_000, generation: 1, processEpoch: 1, registrationRevision: 1, nameAuthorityRevision: 1,
    });
  };
  const rowState = async (key: string): Promise<string> => {
    const entry = await authKv.get(key);
    if (!entry) return "absent";
    if (entry.operation !== "PUT") return entry.operation;
    return parseLedgerRow(entry.value, key).state;
  };

  /**
   * Plant one session row under its own instance-scoped key. `serving` picks which shape the
   * serving id carries and whether its credential row exists: a digest always has one, and the
   * `<sessionId>.s` literal is planted with one, without one, or with a deletion marker, which are
   * the three states the keyed read has to tell apart.
   *
   * The CALLER half always gets a real `cred.` row. The sweep must leave it alone, and a row that
   * was never written could not show that.
   */
  const plant = async (
    state: "active" | SessionTerminalState,
    expMs: number,
    serving: "digest" | "digest-unstaged" | "literal" | "literal-staged" | "literal-deleted" = "digest",
    revoked = { caller: false, serving: false },
  ): Promise<SessionLedgerRow & { ledger: ReturnType<typeof kvSessionLedger> }> => {
    const sessionId = mintLifecycleUid(), instanceId = mintLifecycleUid();
    const staged = await stageAgentMint(registry, { lifecycleUid: uid, credentialId: `${sessionId}.c`, holderPrincipal: "local.worker", sourceChain: ["root"], exp: Date.now() + 600_000 });
    await finalizeAgentMint(registry, staged);
    const credServing = serving.startsWith("digest") ? credentialIdOf(`serving-${sessionId}`) : `${sessionId}.s`;
    if (serving === "digest" || serving === "literal-staged") await stageServing(instanceId, credServing);
    if (serving === "literal-deleted") {
      await stageServing(instanceId, credServing);
      await authKv.delete(epcredRowKey(MANAGER_ENDPOINT, instanceId, credServing));
    }
    const ledger = kvSessionLedger(sessionsKv, instanceId);
    const row: SessionLedgerRow = {
      sessionId, endpoint: MANAGER_ENDPOINT, serving: { instanceId, epoch: 1 },
      holder: { principal: "local.worker", lifecycleUid: uid }, grantSig: "session-sweep-fixture",
      credCaller: `${sessionId}.c`, credServing,
      revoked: { ...revoked }, state: "issuing", exp: expMs,
    };
    assert.equal(await ledger.createIssuing(row), "created");
    assert.equal(await ledger.finalizeActive(sessionId), true);
    if (state !== "active") assert.equal(await ledger.transitionTerminal(sessionId, state), true);
    if (revoked.serving) await ledger.markRevoked(sessionId, credServing);
    return { ...row, state, ledger };
  };
  const callerRowState = (row: SessionLedgerRow) => rowState(credRowKey(uid, row.credCaller));
  const servingRowState = (row: SessionLedgerRow) => rowState(epcredRowKey(MANAGER_ENDPOINT, row.serving.instanceId, row.credServing));
  const revisionOf = async (key: string): Promise<number | undefined> => {
    const entry = await sessionsKv.get(key);
    return entry?.operation === "PUT" ? entry.revision : undefined;
  };
  const scopedKey = (row: SessionLedgerRow) => `session.${row.serving.instanceId}.${row.sessionId}`;

  const expiredDigest = await plant("active", Date.now() - 1_000, "digest");
  const live = await plant("active", Date.now() + 600_000, "digest");
  const noEntry = await plant("closed", Date.now() + 600_000, "literal");
  const literalStaged = await plant("closed", Date.now() + 600_000, "literal-staged");
  const literalDeleted = await plant("closed", Date.now() + 600_000, "literal-deleted");
  // The shape a manager is in between `createIssuing` and its stage: a DIGEST serving id whose
  // key holds nothing yet. It is the shape production writes, so the race guard has to cover it.
  const digestUnstaged = await plant("closed", Date.now() + 600_000, "digest-unstaged");
  check("the planted rows start as planted: a digest row past its exp, a live one, three literal rows whose keys read absent, present and deleted, and a digest row with no key yet",
    (await expiredDigest.ledger.read(expiredDigest.sessionId))?.state === "active" &&
    (await servingRowState(expiredDigest)) === "active" && (await callerRowState(expiredDigest)) === "active" &&
    (await servingRowState(noEntry)) === "absent" && (await servingRowState(literalStaged)) === "active" &&
    ["DEL", "PURGE"].includes(await servingRowState(literalDeleted)) &&
    (await servingRowState(digestUnstaged)) === "absent",
    { noEntry: await servingRowState(noEntry), staged: await servingRowState(literalStaged), deleted: await servingRowState(literalDeleted), digestUnstaged: await servingRowState(digestUnstaged) });

  // A bare-key row: no instance in its key, so the sweep moves it terminal and routes neither id.
  const bareId = mintLifecycleUid(), bareInstance = mintLifecycleUid();
  const bareServing = credentialIdOf(`serving-${bareId}`);
  await stageServing(bareInstance, bareServing);
  const bareRow: SessionLedgerRow = {
    sessionId: bareId, endpoint: MANAGER_ENDPOINT, serving: { instanceId: bareInstance, epoch: 1 },
    holder: { principal: "local.worker", lifecycleUid: uid }, grantSig: "session-sweep-fixture",
    credCaller: `${bareId}.c`, credServing: bareServing,
    revoked: { caller: false, serving: false }, state: "issuing", exp: Date.now() - 1_000,
  };
  assert.equal(await bareLedger.createIssuing(bareRow), "created");
  assert.equal(await bareLedger.finalizeActive(bareId), true);

  // Rows the walk must report rather than skip, and rows that must not stop the pass. All are
  // planted before the service starts, so the first pass already meets them.
  const tombstoned = await plant("active", Date.now() - 1_000, "digest");
  await sessionsKv.delete(scopedKey(tombstoned));
  const poisonInstance = mintLifecycleUid(), poisonId = mintLifecycleUid();
  await sessionsKv.create(`session.${poisonInstance}.${poisonId}`, new TextEncoder().encode("{ not a session row"));
  // A refused row whose POISONED fields name a real credential key. A pass that computed a key from
  // a row that failed the id rules would revoke this; it must still be active afterwards.
  const refusedInstance = mintLifecycleUid(), refusedId = mintLifecycleUid();
  const refusedServing = credentialIdOf(`serving-${refusedId}`);
  await stageServing(refusedInstance, refusedServing);
  await sessionsKv.create(`session.${refusedInstance}.${refusedId}`, new TextEncoder().encode(JSON.stringify({
    sessionId: refusedId, endpoint: MANAGER_ENDPOINT, serving: { instanceId: refusedInstance, epoch: 1 },
    holder: { principal: "local.worker", lifecycleUid: uid }, grantSig: "session-sweep-fixture",
    credCaller: `${refusedId}.c`, credServing: refusedServing, revoked: { caller: false, serving: false },
    state: "active", exp: Date.now() - 1_000, soWhat: "an unknown field the closed schema refuses",
  })));
  // The same shape still in life, which must be left alone, and a value that is not an object.
  const inLifeInstance = mintLifecycleUid(), inLifeId = mintLifecycleUid();
  await sessionsKv.create(`session.${inLifeInstance}.${inLifeId}`, new TextEncoder().encode(JSON.stringify({
    sessionId: inLifeId, endpoint: MANAGER_ENDPOINT, serving: { instanceId: inLifeInstance, epoch: 1 },
    holder: { principal: "local.worker", lifecycleUid: uid }, grantSig: "session-sweep-fixture",
    credCaller: `${inLifeId}.c`, credServing: credentialIdOf(`serving-${inLifeId}`),
    revoked: { caller: false, serving: false }, state: "active", exp: Date.now() + 600_000,
    soWhat: "an unknown field the closed schema refuses",
  })));
  const scalarInstance = mintLifecycleUid(), scalarId = mintLifecycleUid();
  await sessionsKv.create(`session.${scalarInstance}.${scalarId}`, new TextEncoder().encode('"not an object"'));
  const scalarBefore = await revisionOf(`session.${scalarInstance}.${scalarId}`);
  const alongsidePoison = await plant("active", Date.now() - 1_000, "digest");

  const log: string[] = [];
  service = await startAuthService({
    context: { accountPublicKey: swept.accountPublicKey, lifecycleUid: "session-sweep" },
    space, servers: fx.servers, store: swept.store, storeIdentity: swept.store.identity, stateDir: swept.stateDir,
    port: 0, sessionSweepMs: SWEEP_MS, log: (line: string) => { log.push(line); },
  });
  const logged = (needle: string) => log.some((line) => line.includes(needle));

  // 1. An expired row nobody can close any more ends on its own, and its SERVING credential is
  // revoked. The caller row is the control: the sweep never touches that half.
  const collected = await until(() => expiredDigest.ledger.read(expiredDigest.sessionId), r => r?.state === "expired" && r.revoked.serving);
  check("an expired active session is ended and its serving credential is marked revoked, with the caller half untouched",
    collected?.state === "expired" && collected.revoked.serving === true && collected.revoked.caller === false, collected);
  check("the serving credential row is really revoked, and the caller credential row is still active",
    await until(() => servingRowState(expiredDigest), v => v === "revoked") === "revoked" &&
    (await callerRowState(expiredDigest)) === "active");

  // 1b. The in-run CONTROL for where the serving revoke runs. The cell above ran through the shipped service's own sweep
  // against a broker enforcing grants, so it is already a measurement of where that revoke runs.
  // What it cannot show on its own is WHY it worked: a revoke that silently wrote nothing and a
  // revoke the broker accepted both leave a row that reads revoked afterwards if something else
  // revoked it. So the same operation is attempted on the MINT WRITER's own profile, which is
  // where the revoke used to run, on a row of the same shape at a key of its own.
  const mintWriter = await openAuthorityClient({
    server: fx.servers, space, dataAccount: { pub: swept.auth.account.pub, signingSeed: swept.auth.account.signingSeed! },
    label: `sweep-mint-writer-control:${space}`, grants: (id: string) => authorityWriterGrants(space, id), log: () => {},
  });
  try {
    const controlIid = mintLifecycleUid(), controlCred = credentialIdOf(`control-${mintLifecycleUid()}`);
    await stageServing(controlIid, controlCred);
    const controlRef = { id: controlCred, key: epcredRowKey(MANAGER_ENDPOINT, controlIid, controlCred) };
    const onMintWriter = sessionCredentialRevoker(await openSessionAuthStore(mintWriter.nc, space), registry);
    const attempt = async (ref: SessionCredentialRef): Promise<string> => {
      try { await onMintWriter(ref); return "accepted"; } catch (e) { return e instanceof Error ? e.message : String(e); }
    };
    const refused = await attempt(controlRef);
    // The CALLER family on the same profile and the same connection: it succeeds, so a refusal is
    // the grant refusing this key and not a dead connection or a broken revoker.
    const callerStaged = await stageAgentMint(registry, { lifecycleUid: uid, credentialId: `control-${controlIid}.c`, holderPrincipal: "local.worker", sourceChain: ["root"], exp: Date.now() + 600_000 });
    await finalizeAgentMint(registry, callerStaged);
    const callerRef = { id: `control-${controlIid}.c`, key: credRowKey(uid, `control-${controlIid}.c`) };
    const callerOutcome = await attempt(callerRef);
    // An ABSENT key on the same profile. Measured 2026-12-19, correcting what this cell first
    // asserted: the revoker returns before any publish when the key holds no entry, by design, so
    // an absent key answers SUCCESS on a profile that could not have written it. That is what
    // tells a refusal apart from an absence here — the refusal is a publish violation and the
    // absence never reaches a publish — not two different error messages.
    const absentRef = { id: controlCred, key: epcredRowKey(MANAGER_ENDPOINT, mintLifecycleUid(), controlCred) };
    const absentOutcome = await attempt(absentRef);
    check("the mint writer's own profile CANNOT revoke a serving half that exists, while it revokes a caller half on the same connection and no-ops on an absent key",
      refused !== "accepted" && /permission/i.test(refused) && /Publish/.test(refused) && callerOutcome === "accepted" &&
      absentOutcome === "accepted" &&
      (await rowState(controlRef.key)) === "active",
      { refused, callerOutcome, absentOutcome });
  } finally {
    await mintWriter.close();
  }

  // 2. The sweep is not a reaper: a session still inside its life is untouched.
  await wait(SWEEP_MS * 4);
  const untouched = await live.ledger.read(live.sessionId);
  check("a live session is left alone: still active, nothing revoked",
    untouched?.state === "active" && !untouched.revoked.serving && (await servingRowState(live)) === "active", untouched);

  // 3. A terminal row whose `<sessionId>.s` key holds NO entry is collected with no
  // revoke, and NOTHING is written to the row: the half is re-derived by the read on every pass.
  const noEntryBefore = await revisionOf(scopedKey(noEntry));
  await wait(SWEEP_MS * 4);
  const noEntryAfter = await noEntry.ledger.read(noEntry.sessionId);
  check("a literal serving id whose key reads no entry is collected with no revoke and no write to the row",
    noEntryAfter?.state === "closed" && noEntryAfter.revoked.serving === false &&
    (await revisionOf(scopedKey(noEntry))) === noEntryBefore && (await servingRowState(noEntry)) === "absent",
    { noEntryBefore, now: await revisionOf(scopedKey(noEntry)), row: noEntryAfter });

  // 3b. THE RACE THE KEYED READ EXISTS FOR, on the shape production actually writes. A digest
  // serving id whose key holds nothing is the manager between its row create and its stage. An
  // earlier cut of this build read the key only for the `<sessionId>.s` spelling and took every
  // digest as present, so a pass in that window marked the half collected and no later pass ever
  // looked again — the credential that landed a moment afterwards lived to its own expiry. The
  // row must stay unmarked here, and the stage that lands next must still be found.
  const unstagedBefore = await revisionOf(scopedKey(digestUnstaged));
  await wait(SWEEP_MS * 4);
  const unstagedAfter = await digestUnstaged.ledger.read(digestUnstaged.sessionId);
  check("a digest serving id whose key holds nothing yet is NOT marked collected, and the row is not written",
    unstagedAfter?.revoked.serving === false &&
    (await revisionOf(scopedKey(digestUnstaged))) === unstagedBefore,
    { unstagedBefore, now: await revisionOf(scopedKey(digestUnstaged)), row: unstagedAfter });
  // …and the control that makes the cell above mean something: once the credential exists, a
  // later pass finds it. Without that, "not marked" could just as well be a sweep that stopped.
  await stageServing(digestUnstaged.serving.instanceId, digestUnstaged.credServing);
  const unstagedCollected = await until(() => digestUnstaged.ledger.read(digestUnstaged.sessionId), r => r?.revoked.serving === true);
  check("…and once the stage lands, a later pass revokes that same half and marks it",
    unstagedCollected?.revoked.serving === true &&
    await until(() => servingRowState(digestUnstaged), v => v === "revoked") === "revoked",
    { unstagedCollected, key: await servingRowState(digestUnstaged) });

  // 4. The same spelling with a credential at the key takes the digest path.
  const stagedAfter = await until(() => literalStaged.ledger.read(literalStaged.sessionId), r => r?.revoked.serving === true);
  check("a literal serving id whose key holds a credential is revoked by name and marked",
    stagedAfter?.revoked.serving === true && await until(() => servingRowState(literalStaged), v => v === "revoked") === "revoked",
    stagedAfter);

  // 5. A deletion marker is not absence: nothing is marked, the row is not collected,
  // and the key is reported on consecutive passes, which is what the row-phase report buys.
  const deletedAfter = await literalDeleted.ledger.read(literalDeleted.sessionId);
  const markerReports = () => log.filter((l) => l.includes(epcredRowKey(MANAGER_ENDPOINT, literalDeleted.serving.instanceId, literalDeleted.credServing))).length;
  check("a literal serving id whose key carries a deletion marker is left unmarked and reported on more than one pass",
    deletedAfter?.revoked.serving === false && await until(markerReports, n => n >= 2) >= 2,
    { row: deletedAfter, reports: markerReports() });

  // 6. A bare-key row past its exp is moved terminal and routes neither id.
  const bareAfter = await until(() => bareLedger.read(bareId), r => r?.state === "expired");
  check("a bare-key row past its exp is moved terminal and neither of its ids is routed",
    bareAfter?.state === "expired" && bareAfter.revoked.serving === false && bareAfter.revoked.caller === false &&
    (await rowState(epcredRowKey(MANAGER_ENDPOINT, bareInstance, bareServing))) === "active",
    bareAfter);

  // 7. A refused row past its exp is moved terminal with only `state` changed, and the
  // credential its poisoned fields name is still active: no key was computed from those fields.
  const refusedRaw = await until(async () => {
    const e = await sessionsKv.get(`session.${refusedInstance}.${refusedId}`);
    return e?.operation === "PUT" ? JSON.parse(new TextDecoder().decode(e.value)) as Record<string, unknown> : undefined;
  }, v => v?.state === "expired");
  check("a parse-refused row past its exp is moved to expired with only its state changed",
    refusedRaw?.state === "expired" && refusedRaw.soWhat === "an unknown field the closed schema refuses" &&
    refusedRaw.credServing === refusedServing, refusedRaw);
  check("and the credential its refused fields name was never revoked",
    (await rowState(epcredRowKey(MANAGER_ENDPOINT, refusedInstance, refusedServing))) === "active");

  // 8. The other two refused shapes: in life, and not an object.
  const inLifeEntry = await sessionsKv.get(`session.${inLifeInstance}.${inLifeId}`);
  const inLifeRaw = inLifeEntry?.operation === "PUT" ? JSON.parse(new TextDecoder().decode(inLifeEntry.value)) as Record<string, unknown> : undefined;
  check("an in-life parse-refused row is reported and left active, and a value that is not an object is left byte-identical",
    inLifeRaw?.state === "active" && (await revisionOf(`session.${scalarInstance}.${scalarId}`)) === scalarBefore &&
    await until(() => logged(scalarId), v => v) === true,
    { inLifeRaw, scalarBefore, scalarNow: await revisionOf(`session.${scalarInstance}.${scalarId}`) });

  // 9. A deletion marker on a SESSION key is SEEN. The control is `kv.keys()` over the same store:
  // it filters the marker away, so a sweep that enumerated with it would skip this key silently.
  const keyed: string[] = [];
  for await (const k of await sessionsKv.keys("session.>")) keyed.push(k);
  check("a deletion marker under session.> is reported, and kv.keys() does not even list that key",
    await until(() => logged(scopedKey(tombstoned)), v => v) === true && !keyed.includes(scopedKey(tombstoned)),
    { reported: log.filter((l) => l.includes(tombstoned.sessionId)), keyedHasIt: keyed.includes(scopedKey(tombstoned)) });

  // 10. A malformed row is reported and the valid row planted beside it in the same pass is still
  // ended. The valid row is the control: a poison row that aborted the pass would have left it active.
  const beside = await until(() => alongsidePoison.ledger.read(alongsidePoison.sessionId), r => r?.state === "expired");
  check("a malformed row is reported and the valid row in the same pass is still collected",
    await until(() => logged(poisonId), v => v) === true && beside?.state === "expired",
    { reported: log.filter((l) => l.includes(poisonId)), beside });

  // 11. A collected terminal row is never written again. The control is a row that DOES change in
  // the same window, so "unchanged" cannot be a sweep that simply was not running.
  const settledBefore = await revisionOf(scopedKey(expiredDigest));
  const movingBefore = await revisionOf(scopedKey(live));
  await live.ledger.transitionTerminal(live.sessionId, "closed"); // the control row now needs collecting
  await until(() => live.ledger.read(live.sessionId), r => r?.revoked.serving === true);
  check("a collected row is not written again while another row in the same passes is",
    (await revisionOf(scopedKey(expiredDigest))) === settledBefore &&
    (await revisionOf(scopedKey(live))) !== movingBefore,
    { settledBefore, settledNow: await revisionOf(scopedKey(expiredDigest)), movingBefore, movingNow: await revisionOf(scopedKey(live)) });

  // 12. The census, on the account where NOTHING sweeps, calls an expired active row unsettled.
  const quietWriter = await owned(unswept.space, unswept);
  const quietRegistry = await openLifecycleRegistry(quietWriter, unswept.space);
  const quietHolder = await activateLifecycle(quietRegistry, { owner: "local", actor: "worker", managerInstance: "fixture" });
  const quietSessions = await new Kvm(quietWriter).open(sessionsBucket(unswept.space));
  const quietAuth = await new Kvm(quietWriter).open(epAuthBucket(unswept.space));
  const quietId = mintLifecycleUid(), quietInstance = mintLifecycleUid();
  const quietLedger = kvSessionLedger(quietSessions, quietInstance);
  const quietServing = credentialIdOf(`serving-${quietId}`);
  const quietRow: SessionLedgerRow = {
    sessionId: quietId, endpoint: MANAGER_ENDPOINT, serving: { instanceId: quietInstance, epoch: 1 },
    holder: { principal: "local.worker", lifecycleUid: quietHolder.mapping.lifecycleUid }, grantSig: "session-sweep-fixture",
    credCaller: `${quietId}.c`, credServing: quietServing,
    revoked: { caller: false, serving: false }, state: "issuing", exp: Date.now() - 1_000,
  };
  assert.equal(await quietLedger.createIssuing(quietRow), "created");
  assert.equal(await quietLedger.finalizeActive(quietId), true);
  const quietRecords = await new Kvm(quietWriter).open(recordsBucket(unswept.space));
  const census = await observeAuthorityQuiescence(quietAuth, quietRecords, quietSessions,
    { space: unswept.space, accountPublicKey: unswept.accountPublicKey, nowMs: Date.now() });
  check("the idle-work census reports an expired active session as unsettled work",
    !census.unknown && census.unsettledAuthorityRows > 0 && census.liveAuthorityRows === 0, census);

  // THE KEY MUST BE THERE FOR A REFUSED REVOKE TO MEAN ANYTHING. The pass reads the serving key
  // before it asks for the half, so a row whose credential was never staged is passed over and
  // nothing is asked. The two cells below measure a revoke that is ASKED FOR and fails, then one
  // asked for again that succeeds, so the row a mint would have written is staged here.
  // AFTER the census, not before: a staged credential is a LIVE authority row, and the census cell
  // above reads zero of those. Staging it earlier would make that cell measure this fixture.
  await serveIssuanceGateKv(quietAuth, unswept.space, { endpoint: MANAGER_ENDPOINT, instanceId: quietInstance }).stage({
    credentialId: quietServing, credentialKey: newIdentity().id, holderPrincipal: "local.worker",
    endpoint: MANAGER_ENDPOINT, lifecycleUid: quietInstance, sourceChain: ["root"], state: "active",
    exp: Date.now() + 600_000, generation: 1, processEpoch: 1, registrationRevision: 1, nameAuthorityRevision: 1,
  });

  // 13-14. The pass itself, driven directly on the account NOTHING sweeps, so no service competes
  // for these rows. The revoker is the real one, on the account's own connection.
  const quietJsm = await jetstreamManager(quietWriter);
  const quietStore = await openSessionAuthStore(quietWriter, unswept.space);
  const quietRevoker = sessionCredentialRevoker(quietStore, quietRegistry);
  const sweepQuiet = async (
    revokeCredential: (ref: SessionCredentialRef) => void | Promise<void>,
    over?: { now?: () => number; marginMs?: number },
  ) =>
    sweepSessionStore({
      jsm: quietJsm, kv: quietSessions, space: unswept.space, revokeCredential,
      readServingKey: async (ref) => {
        const entry = await quietAuth.get(ref.key);
        return !entry ? "absent" : entry.operation === "PUT" ? "present" : "deleted";
      },
      seq: 1, maxRows: 64, signal: new AbortController().signal, ...over,
    });

  const asked: SessionCredentialRef[] = [];
  await sweepQuiet((ref) => { asked.push(ref); throw new Error("the fixture refuses this credential"); });
  const afterFailure = await quietLedger.read(quietId);
  // The pass walks the STREAM, so one key is visited once per message written under it and every
  // visit re-reads the current row: a row the pass could not mark is asked for again later in the
  // same pass. The count is therefore not the invariant. What is: every ask is the SERVING half at
  // the key core routed it to, the caller half is never asked for, and the mark stays unset.
  const servingKey = epcredRowKey(MANAGER_ENDPOINT, quietInstance, quietRow.credServing);
  check("a revoke that fails leaves its mark unset, and the pass asked for the SERVING half alone, at the key core routed it to",
    afterFailure?.state === "expired" && afterFailure.revoked.serving === false && afterFailure.revoked.caller === false &&
    asked.length >= 1 && asked.every((ref) => ref.id === quietRow.credServing && ref.key === servingKey),
    { asked, afterFailure });

  const retried: SessionCredentialRef[] = [];
  await sweepQuiet((ref) => { retried.push(ref); return quietRevoker(ref); });
  const retriedRow = await quietLedger.read(quietId);
  check("a later pass retries exactly that half and the mark is set once the revoke returned",
    retriedRow?.revoked.serving === true && retried.length === 1 && retried[0]!.id === quietRow.credServing, { retried, retriedRow });

  const refusal = async (run: () => Promise<unknown>): Promise<string> => {
    try { await run(); return "accepted"; } catch (e) { return e instanceof Error ? e.message : String(e); }
  };
  const nanClock = await refusal(() => sweepQuiet(() => {}, { now: () => Number.NaN }));
  const badMargin = await refusal(() => sweepQuiet(() => {}, { marginMs: -1 }));
  const goodMargin = await refusal(() => sweepQuiet(() => {}, { marginMs: 0 }));
  check("a malformed clock and a negative margin are refused, and a well-formed margin is accepted",
    /clock/.test(nanClock) && /margin/.test(badMargin) && goodMargin === "accepted",
    { nanClock, badMargin, goodMargin });
} catch (error) {
  check(`harness: ${error instanceof Error ? error.stack : String(error)}`, false);
} finally {
  await service?.close();
  for (const nc of connections) await nc.close().catch(() => {});
  await fx.close();
  if (passed() + failed() !== 21) check(`cell count: ran ${passed() + failed()}, expected 21`, false);
  finish();
}
process.exit(process.exitCode ?? 0);
