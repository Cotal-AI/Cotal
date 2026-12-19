/**
 * Does the SHIPPED auth service collect an expired session? Against a real broker, with the real
 * `startAuthService` and the real stores, so the question is whether a session that nobody can close
 * any more stops being authority on its own (SPEC §13.6).
 *
 * Every cell plants its row with the account's own connection and then reads it back through the
 * ledger. A credential the sweep must revoke is a REAL credential-ledger row, staged and finalized
 * through the shipped registry, so "revoked" is read off that row and not only off the mark the
 * session row carries.
 *
 * The second account runs NO auth service. It is the control: the census reads a planted row there
 * while nothing sweeps it, so "the census calls this unsettled" is not a race with the sweep.
 */
import assert from "node:assert/strict";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { Kvm } from "@nats-io/kv";
import {
  credRowKey, endpointToken, epAuthBucket, credsFromJwt, mintCreds, mintLifecycleUid, newIdentity,
  parseLedgerRow, recordsBucket, sessionsBucket, setupSpaceStreams, standaloneConnectOpts,
  type SessionLedgerRow,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { activateLifecycle, openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { finalizeAgentMint, stageAgentMint } from "../src/credential-ledger.js";
import { kvSessionLedger } from "../src/session-ledger.js";
import { observeAuthorityQuiescence } from "../src/quiescence-authority.js";
import { startAuthService } from "../src/index.js";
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
  const ledger = kvSessionLedger(sessionsKv);
  const endpoint = "org.example.sweep";

  /** Plant one session row plus a REAL caller credential row the sweep has to revoke by name. */
  const plant = async (state: SessionLedgerRow["state"], expMs: number, revoked = { caller: false, serving: false }): Promise<SessionLedgerRow> => {
    const sessionId = mintLifecycleUid(), instanceId = mintLifecycleUid();
    const credentialId = `${sessionId}.c`;
    const staged = await stageAgentMint(registry, { lifecycleUid: uid, credentialId, holderPrincipal: "local.worker", sourceChain: ["root"], exp: Date.now() + 600_000 });
    await finalizeAgentMint(registry, staged);
    const row: SessionLedgerRow = {
      sessionId, endpoint, serving: { instanceId, epoch: 1 },
      holder: { principal: "local.worker", lifecycleUid: uid }, grantSig: "session-sweep-fixture",
      credCaller: `${uid}.${credentialId}`, credServing: `${endpointToken(endpoint)}.${instanceId}.${sessionId}.s`,
      revoked: { ...revoked }, state: "issuing", exp: expMs,
    };
    assert.equal(await ledger.createIssuing(row), "created");
    if (state === "active" || state !== "issuing") assert.equal(await ledger.finalizeActive(sessionId), true);
    if (state !== "issuing" && state !== "active") assert.equal(await ledger.transitionTerminal(sessionId, state), true);
    if (revoked.caller) await ledger.markRevoked(sessionId, row.credCaller);
    if (revoked.serving) await ledger.markRevoked(sessionId, row.credServing);
    return { ...row, state };
  };
  const callerCredentialRevoked = async (row: SessionLedgerRow): Promise<boolean> => {
    const entry = await authKv.get(credRowKey(uid, `${row.sessionId}.c`));
    return entry?.operation === "PUT" && parseLedgerRow(entry.value, entry.key).state === "revoked";
  };

  const expiredActive = await plant("active", Date.now() - 1_000);
  const closedHalf = await plant("closed", Date.now() + 600_000, { caller: false, serving: true });
  const live = await plant("active", Date.now() + 600_000);
  check("the planted rows start as planted: one expired active, one closed with the caller still owed, one live",
    (await ledger.read(expiredActive.sessionId))?.state === "active" &&
    (await ledger.read(closedHalf.sessionId))?.state === "closed" &&
    (await ledger.read(live.sessionId))?.state === "active" &&
    !(await callerCredentialRevoked(expiredActive)) && !(await callerCredentialRevoked(closedHalf)));

  service = await startAuthService({
    context: { accountPublicKey: swept.accountPublicKey, lifecycleUid: "session-sweep" },
    space, servers: fx.servers, store: swept.store, storeIdentity: swept.store.identity, stateDir: swept.stateDir,
    port: 0, sessionSweepMs: SWEEP_MS,
  });

  // 1. An expired row nobody can close any more ends on its own, and its credential is revoked.
  const collected = await until(() => ledger.read(expiredActive.sessionId), r => r?.state === "expired" && r.revoked.caller && r.revoked.serving);
  check("an expired active session is ended and both its credentials are marked revoked",
    collected?.state === "expired" && collected.revoked.caller === true && collected.revoked.serving === true, collected);
  check("the serving session's caller credential row is really revoked, not only marked",
    await until(() => callerCredentialRevoked(expiredActive), v => v) === true);

  // 2. A closed row whose other half never completed is retried until it does.
  const retried = await until(() => ledger.read(closedHalf.sessionId), r => r?.revoked.caller === true);
  check("a terminal row with one unmarked credential has that credential revoked by a later pass",
    retried?.state === "closed" && retried.revoked.caller === true && retried.revoked.serving === true, retried);
  check("that retry revoked the real credential row too", await callerCredentialRevoked(closedHalf) === true);

  // 3. The sweep is not a reaper: a session still inside its life is untouched.
  await wait(SWEEP_MS * 4);
  const untouched = await ledger.read(live.sessionId);
  check("a live session is left alone: still active, neither credential revoked",
    untouched?.state === "active" && !untouched.revoked.caller && !untouched.revoked.serving &&
    !(await callerCredentialRevoked(live)), untouched);

  // 4. The census, on the account where NOTHING sweeps, calls an expired active row unsettled.
  const quietWriter = await owned(unswept.space, unswept);
  const quietRegistry = await openLifecycleRegistry(quietWriter, unswept.space);
  const quietHolder = await activateLifecycle(quietRegistry, { owner: "local", actor: "worker", managerInstance: "fixture" });
  const quietSessions = await new Kvm(quietWriter).open(sessionsBucket(unswept.space));
  const quietLedger = kvSessionLedger(quietSessions);
  const quietId = mintLifecycleUid(), quietInstance = mintLifecycleUid();
  const quietRow: SessionLedgerRow = {
    sessionId: quietId, endpoint, serving: { instanceId: quietInstance, epoch: 1 },
    holder: { principal: "local.worker", lifecycleUid: quietHolder.mapping.lifecycleUid }, grantSig: "session-sweep-fixture",
    credCaller: `${quietHolder.mapping.lifecycleUid}.${quietId}.c`,
    credServing: `${endpointToken(endpoint)}.${quietInstance}.${quietId}.s`,
    revoked: { caller: false, serving: false }, state: "issuing", exp: Date.now() - 1_000,
  };
  assert.equal(await quietLedger.createIssuing(quietRow), "created");
  assert.equal(await quietLedger.finalizeActive(quietId), true);
  const quietAuth = await new Kvm(quietWriter).open(epAuthBucket(unswept.space));
  const quietRecords = await new Kvm(quietWriter).open(recordsBucket(unswept.space));
  const census = await observeAuthorityQuiescence(quietAuth, quietRecords, quietSessions,
    { space: unswept.space, accountPublicKey: unswept.accountPublicKey, nowMs: Date.now() });
  check("the idle-work census reports an expired active session as unsettled work",
    !census.unknown && census.unsettledAuthorityRows > 0 && census.liveAuthorityRows === 0, census);
} catch (error) {
  check(`harness: ${error instanceof Error ? error.stack : String(error)}`, false);
} finally {
  await service?.close();
  for (const nc of connections) await nc.close().catch(() => {});
  await fx.close();
  if (passed() + failed() !== 7) check(`cell count: ran ${passed() + failed()}, expected 7`, false);
  finish();
}
process.exit(process.exitCode ?? 0);
