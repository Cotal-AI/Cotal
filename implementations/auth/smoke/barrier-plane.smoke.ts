/**
 * R1/#29 barrier-executor plane smoke (SPEC 13.1/13.9) — proves the auth service's THIRD
 * self-minted connection (the BARRIER EXECUTOR) end-to-end:
 *
 *  - {@link authorityBarrierGrants} connId hygiene (a subject-unsafe connId never widens the inbox);
 *  - GRANT SUFFICIENCY by execution: the FULL takeover barrier (durable intent, freeze CAS,
 *    LastPerSubject family enumeration via the per-run consumer, revokes, epoch head CAS,
 *    reopen) runs over a connection holding EXACTLY that profile;
 *  - GRANT CONFINEMENT: no mint-key writes (`bysrc.`/`uid.`), no `srcgate.`/`session.` writes,
 *    no stream create, no consumer authority on the records stream;
 *  - {@link enumerateOperationIntents}: skips the multi-segment session release pins, sees real
 *    intents, throws on an unknown-kind intent (closed set);
 *  - BOOT CRASH-RESUME through the REAL plane ({@link openAuthAuthorityPlane}): a mid-crash
 *    takeover (evictor failed, gate frozen, intent durable) is finished by the next boot when
 *    eviction verifies, and a boot whose eviction still fails comes up ANYWAY with the alias
 *    left frozen (fail-closed, loud) — one wedged alias never holds the whole space hostage;
 *  - the {@link makeDeliveryAdminEvictor} seam fails CLOSED (verifiedGone:false, honest note)
 *    when no delivery daemon serves the rail.
 *
 * Run: pnpm smoke:barrier-plane:auth   (needs nats-server on PATH; local-only)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kvm } from "@nats-io/kv";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { contractDigest, createEndpointStreams, createSpaceAuth, ensureAuthorityStores, epAuthBucket, EpEnvelopeError, epfEffectSubject, epfStreamName, epfSubject, epwStreamName, isReachable, mintLifecycleUid, parseEffectFact, parseWorkTerminalFact, poolConsumerConfig, publishFactCreateOnly, readLastFact, readRecordLeader, recordAtomicKey, recordsBucket, RETIREMENT_FRONTIER, serverConfig, updateRecordEntry, workTerminalSubject, type EvictionResult } from "@cotal-ai/core";
import { openAdmissionMediator, mediatedRequestFromSubject, obtainEpfObligation, obtainSelfObligation, acceptSelfObligation } from "../src/admission-mediator.js";
import { makeRecordsScannerOverConnection } from "../src/records-scanner.js";
import { deriveOwnerToken, openAuthAuthorityPlane } from "../src/index.js";
import { authorityBarrierGrants, barrierExecutorSettlementGrants, openAuthorityClient } from "../src/authority-client.js";
import { makeDeliveryAdminEvictor } from "../src/barrier-evict.js";
import { ensureRootCredential } from "../src/root-credential.js";
import { renewAgentRoot } from "../src/agent-root-renewal.js";
import { rootRenewalDue } from "../src/root-renewal-write.js";
import { authorizeConnectCredential, openConnectReader } from "../src/connect-reader.js";
import type { ValidatedUserToken } from "../src/token.js";
import { isCasLoss } from "@cotal-ai/core";
import { grantActor, grantManagedActor, ledgerAuthorizeAgentExchange, newActorToken, revokeActor } from "../src/ledger.js";
import { observeGate, openLifecycleRegistry, readLifecycleHeadForOperation, registryStores, type LifecycleRegistry } from "../src/lifecycle-registry.js";
import { credRowKey, enumerateOperationIntents, markLedgerRowRevoked, parseLedgerRow, runAgentTakeoverBarrier, type EvictPrincipal } from "../src/credential-ledger.js";
import { runAgentRetirementBarrier, type RetirementDeps } from "../src/retirement-barrier.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const awaitExit = (proc: ReturnType<typeof spawn>, timeoutMs = 3000): Promise<void> =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", () => resolve());
    setTimeout(resolve, timeoutMs);
  });
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); } };
const throwsSync = (fn: () => unknown): boolean => { try { fn(); return false; } catch { return true; } };
const rejects = async (fn: () => Promise<unknown>): Promise<string> => { try { await fn(); return ""; } catch (e) { return (e as Error)?.message ?? String(e); } };

const space = `barpl-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const tmp = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const dir = join(tmp, "state");
mkdirSync(dir, { recursive: true });
writeFileSync(join(tmp, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(tmp, "js") }));
const srv = spawn("nats-server", ["-c", join(tmp, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, tmp);

const OWNER = deriveOwnerToken("s".repeat(32), "better-auth|human-1");
const dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
const quiet = () => {};
const okEvictor = (calls: string[]): EvictPrincipal => async (principal) => {
  calls.push(principal);
  return { principal, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true } satisfies EvictionResult;
};
const failEvictor: EvictPrincipal = async (principal) => ({ principal, kicked: 0, remaining: 1, verifiedGone: false, scanComplete: true, note: "probe: eviction refused" });

async function checkRootMintAcrossTakeover(wreg: LifecycleRegistry, breg: LifecycleRegistry) {
  const lifecycleUid = mintLifecycleUid();
  const args = { owner: OWNER, actor: "takeover_race", lifecycleUid, managerInstance: "smoke" };
  const kv = registryStores(wreg).authKv;
  const put = kv.put;
  let pausedKey: string | undefined;
  let barrierResult: Awaited<ReturnType<typeof runAgentTakeoverBarrier>> | undefined;
  kv.put = async (key, value, options) => {
    if (!pausedKey && key.startsWith(`cred.${lifecycleUid}.`) && options?.previousSeq === 0) {
      pausedKey = key;
      barrierResult = await runAgentTakeoverBarrier(breg, { ...args, opId: mintLifecycleUid() }, { evictPrincipal: okEvictor([]) });
    }
    return put.call(kv, key, value, options);
  };
  try {
    const refusal = await rejects(() => ensureRootCredential(wreg, args));
    check("a first root mint fenced by a completed takeover still refuses", barrierResult?.toGeneration === 2 && refusal.includes("lost its fence"), refusal);
    const head = await readLifecycleHeadForOperation(breg, args.owner, args.actor);
    check("the fenced mint does not stamp a replacement root", head?.mapping.processEpoch === 2 && head.mapping.currentCredentialId === undefined);
  } finally {
    kv.put = put;
  }
}

async function checkRootRenewalAcrossTakeover(wreg: LifecycleRegistry, breg: LifecycleRegistry, reader: Awaited<ReturnType<typeof openConnectReader>>) {
  const day = 86_400_000, lifecycleUid = mintLifecycleUid();
  const args = { owner: OWNER, actor: "renewal_freeze_race", lifecycleUid, managerInstance: "smoke" };
  const { credentialId } = await ensureRootCredential(wreg, { ...args, now: () => Date.now() - 70 * day });
  const key = credRowKey(lifecycleUid, credentialId), { authKv } = registryStores(wreg);
  const before = (await authKv.get(key))!;
  const original = parseLedgerRow(before.value, key);
  const barrierKv = registryStores(breg).authKv, update = barrierKv.update;
  // Pause containment before its first root state write. The takeover's own gate freeze still
  // runs through the real broker, as does the renewal's competing conditional publish.
  barrierKv.update = (k, ...rest) => {
    if (k === key) return Promise.reject(new Error("smoke: containment paused at the root"));
    return update.call(barrierKv, k, ...rest);
  };
  try {
    let checks = 0;
    const result = await renewAgentRoot(wreg, { ...args, credentialId }, 90 * day, async () => {
      if (++checks !== 2) return;
      await assert.rejects(runAgentTakeoverBarrier(breg, { ...args, opId: mintLifecycleUid() }, { evictPrincipal: okEvictor([]) }), /containment paused at the root/);
    }).then(() => undefined, (error: unknown) => error);
    const after = (await authKv.get(key))!, gate = await observeGate(breg, lifecycleUid);
    check("the broker refuses a root extension after the takeover freeze wins",
      checks === 2 && gate?.row.state === "frozen" && after.revision === before.revision && isCasLoss(result), result);
    const refusal = await rejects(() => ensureRootCredential(wreg, { ...args, now: () => original.exp + 1 }));
    check("the stamped root still refuses exchange at its original deadline during stalled containment", refusal.includes("expired at"), refusal);
    const token = { owner: OWNER, act: { actor: args.actor, credentialId, lifecycleUid } } as ValidatedUserToken;
    await authorizeConnectCredential(reader, token, () => original.exp - 1);
    await assert.rejects(authorizeConnectCredential(reader, token, () => original.exp + 1), /expired at/);
    check("connect admission still checks the original expiry against the broker row", true);
  } finally { barrierKv.update = update; }
}

async function checkRootRenewalAgainstRowMovement(wreg: LifecycleRegistry) {
  const day = 86_400_000;
  const { authKv } = registryStores(wreg);
  const now = Date.now();
  check("the renewal window excludes exactly 60 seconds and includes exactly 30 days",
    !rootRenewalDue(now + 60_000, now) && rootRenewalDue(now + 60_001, now)
    && rootRenewalDue(now + 30 * day, now) && !rootRenewalDue(now + 30 * day + 1, now));
  for (const outcome of ["returning", "near_expiry", "revoke"] as const) {
    const args = { owner: OWNER, actor: `renewal_${outcome}`, lifecycleUid: mintLifecycleUid(), managerInstance: "smoke" };
    const remaining = outcome === "near_expiry" ? 45_000 : outcome === "returning" ? 5 * day : 20 * day;
    const { credentialId } = await ensureRootCredential(wreg, { ...args, now: () => Date.now() - 90 * day + remaining });
    const key = credRowKey(args.lifecycleUid, credentialId), before = (await authKv.get(key))!;
    let checks = 0;
    let seen: Awaited<ReturnType<typeof ensureRootCredential>> | undefined, error: unknown;
    try {
      const recheck = async () => { if (++checks === 1 && outcome === "revoke") await markLedgerRowRevoked(authKv, key); };
      if (outcome === "revoke") await renewAgentRoot(wreg, { ...args, credentialId }, 90 * day, recheck);
      else seen = await ensureRootCredential(wreg, args, undefined, recheck);
    } catch (err) { error = err; }
    const after = (await authKv.get(key))!, original = parseLedgerRow(before.value, key), current = parseLedgerRow(after.value, key);
    if (outcome === "returning") {
      check("authenticated use with five days left extends the exact stamped root",
        error === undefined && seen?.credentialId === credentialId && seen.expiresAtMs === current.exp
        && after.revision > before.revision && current.exp > original.exp
        && JSON.stringify({ ...current, exp: original.exp }) === JSON.stringify(original), error);
    } else if (outcome === "near_expiry") {
      check("the last minute still permits exchange without renewing the root",
        seen?.credentialId === credentialId && seen.expiresAtMs === original.exp
        && checks === 0 && after.revision === before.revision && error === undefined, error);
    } else {
      check("the expected root revision prevents overwriting a revocation that precedes the gate touch",
        isCasLoss(error) && current.state === "revoked" && current.exp === original.exp, error);
    }
  }
}

async function checkRootRenewalAfterParentLoss(wreg: LifecycleRegistry) {
  const day = 86_400_000, lifecycleUid = mintLifecycleUid();
  const args = { owner: OWNER, actor: "renewal_parent_change", lifecycleUid, managerInstance: "smoke" };
  const parent = "renewal_parent", { actorToken, tokenHash } = newActorToken();
  grantActor(dir, { owner: OWNER, actor: parent, scope: ["admin"], allowSubscribe: [], allowPublish: [] });
  grantManagedActor(dir, { owner: OWNER, actor: args.actor, lifecycleUid, parent: `${OWNER}.${parent}`,
    scope: [], allowSubscribe: [], allowPublish: [], tokenHash, custody: { kind: "foreground" } });
  const { credentialId } = await ensureRootCredential(wreg, { ...args, now: () => Date.now() - 70 * day });
  const key = credRowKey(lifecycleUid, credentialId), { authKv } = registryStores(wreg);
  const before = (await authKv.get(key))!;
  const gate = (await observeGate(wreg, lifecycleUid))!;
  let reads = 0;
  const refusal = await rejects(() => renewAgentRoot(wreg, { ...args, credentialId }, 90 * day, async () => {
    if (++reads === 2) assert.equal(revokeActor(dir, OWNER, parent), true);
    ledgerAuthorizeAgentExchange(dir, OWNER, args.actor, actorToken);
  }));
  check("a parent revoke after the gate touch refuses renewal without changing the root",
    reads === 2 && refusal.includes("no longer granted") && (await observeGate(wreg, lifecycleUid))!.revision > gate.revision
    && (await authKv.get(key))!.revision === before.revision, refusal);
}

async function checkRootMintRetryGuards(wreg: LifecycleRegistry, breg: LifecycleRegistry, retirementDeps: RetirementDeps) {
  const kv = registryStores(wreg).authKv;
  const { get, put } = kv;
  for (const scenario of ["frozen", "retired", "revoked"] as const) {
    const lifecycleUid = mintLifecycleUid();
    const args = { owner: OWNER, actor: `root_${scenario}`, lifecycleUid, managerInstance: "smoke" };
    const opId = mintLifecycleUid();
    let stagedKey: string | undefined;
    let winnerId: string | undefined;
    let interleaved = false;
    let gateReads = 0;
    kv.get = (key, ...rest) => {
      if (interleaved && key === `gate.${lifecycleUid}`) gateReads++;
      return get.call(kv, key, ...rest);
    };
    kv.put = async (key, value, options) => {
      const revision = await put.call(kv, key, value, options);
      if (stagedKey || !key.startsWith(`cred.${lifecycleUid}.`) || options?.previousSeq !== 0) return revision;
      stagedKey = key;
      if (scenario === "frozen") {
        await assert.rejects(runAgentTakeoverBarrier(breg, { ...args, opId }, { evictPrincipal: failEvictor }), /probe: eviction refused/);
      } else if (scenario === "retired") {
        await runAgentRetirementBarrier(breg, { ...args, opId, frontierStreams: [epfStreamName(space), epwStreamName(space)] }, retirementDeps);
      } else {
        ({ credentialId: winnerId } = await ensureRootCredential(wreg, args));
        assert.notEqual(credRowKey(lifecycleUid, winnerId), stagedKey);
        await markLedgerRowRevoked(kv, credRowKey(lifecycleUid, winnerId));
      }
      interleaved = true;
      return revision;
    };
    try {
      await assert.rejects(ensureRootCredential(wreg, args), (error) => {
        assert.ok(interleaved && error instanceof EpEnvelopeError && error.code === "permission-denied");
        if (scenario === "revoked") {
          assert.ok(winnerId && error.message.includes(`(${winnerId}) is revoked`));
        } else {
          assert.ok(error.message.includes(`the mint for ${stagedKey} lost its fence`));
          // Finalize reads its pin; the refusal handler observes the gate once and does not re-enter minting.
          assert.equal(gateReads, 2);
        }
        return true;
      });
    } finally {
      kv.get = get;
      kv.put = put;
    }
    assert.ok(stagedKey);
    const loser = await kv.get(stagedKey);
    assert.ok(loser && parseLedgerRow(loser.value, stagedKey).state === "revoked");
    const gate = await observeGate(breg, lifecycleUid);
    const head = await readLifecycleHeadForOperation(breg, OWNER, args.actor);
    if (scenario === "revoked") {
      check("a first root mint retries but refuses the revoked winner",
        gate?.row.state === "open" && gate.row.generation === 1 && head?.mapping.currentCredentialId === winnerId);
    } else {
      check(`a first root mint does not retry across a ${scenario} gate`,
        gate?.row.state === scenario && gate.row.op?.opId === opId
        && head?.mapping.state === (scenario === "retired" ? "retired" : "active") && head.mapping.currentCredentialId === undefined);
    }
  }
}

/** "denied" iff the failure is an authorization rejection — anything else rethrows so a broken
 *  fixture can never false-pass as confinement. */
async function denied(fn: () => Promise<unknown>): Promise<"allowed" | "denied"> {
  try {
    await fn();
    return "allowed";
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    if (/permission|authorization|not authorized|timeout/i.test(msg)) return "denied";
    throw e;
  }
}

let writer: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
let barrier: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
try {
  // ---- A. connId subject hygiene ----
  const okId = "abcd1234efgh";
  check("the barrier grant builds a scoped inbox for a well-formed connId", authorityBarrierGrants(space, okId).subscribe[0] === `_INBOX_${okId}.>`);
  for (const bad of [">", "*", "a.b", ""]) {
    check(`barrier grant REFUSES a subject-unsafe connId ${JSON.stringify(bad)}`, throwsSync(() => authorityBarrierGrants(space, bad)));
  }
  // The D14 executor-settlement composition (SPEC 13.9 "Retirement settlement"): per listed pool
  // the wrk terminal publish + the lease CAS, plus ONE EPF leader read; poolless refuses; no
  // epw enqueue row ever (the expired-only reconcile structurally never repairs).
  check("the executor settlement grant emits exactly the per-pool wrk publish + lease CAS + one EPF leader read",
    JSON.stringify(barrierExecutorSettlementGrants(space, "jobsrv", ["pa", "pb"]).publish) === JSON.stringify([
      `cotal.${space}.epf.jobsrv.wrk.pa.>`,
      `$KV.${recordsBucket(space)}.lease.jobsrv.pa.>`,
      `cotal.${space}.epf.jobsrv.wrk.pb.>`,
      `$KV.${recordsBucket(space)}.lease.jobsrv.pb.>`,
      `$JS.API.STREAM.MSG.GET.EPF_${space}`,
    ]));
  check("the executor settlement grant REFUSES a poolless list (a poolless settlement authority is none)",
    throwsSync(() => barrierExecutorSettlementGrants(space, "jobsrv", [])));
  check("the executor settlement grant emits NO epw enqueue and NO consumer authority",
    barrierExecutorSettlementGrants(space, "jobsrv", ["pa"]).publish.every((r) => !r.includes(".epw.") && !r.includes("CONSUMER.")));

  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);

  // ---- B. seed through the real issuance path (writer profile, unchanged) ----
  writer = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:auth-mint:${space}`, grants: (id) => (void id, { publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: quiet });
  await ensureAuthorityStores(await jetstreamManager(writer.nc), new Kvm(writer.nc), space);
  // The endpoint streams (EPF/EPW/EPE/...) must exist for the retirement frontier step to read
  // their last_seq; a real deployment creates them at space setup. The grant fix (barrier holds
  // STREAM.INFO on the frontier set) is what F2 exercises, but INFO on a nonexistent stream is
  // 'stream not found', so create them here as the provisioner would.
  await createEndpointStreams(await jetstreamManager(writer.nc), new Kvm(writer.nc), space);
  const wreg = await openLifecycleRegistry(writer.nc, space);
  const uid1 = mintLifecycleUid();
  const { credentialId: cred1 } = await ensureRootCredential(wreg, { owner: OWNER, actor: "worker1", lifecycleUid: uid1, managerInstance: "smoke" });

  // ---- the barrier connection under test ----
  barrier = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:auth-barrier:${space}`, grants: (id) => authorityBarrierGrants(space, id), log: quiet });
  // The barrier profile holds NO auth-stream CONSUMER.CREATE; enumeration runs on the SEALED scanner
  // (a SEPARATE credential — modeled here over the broad writer connection, since the barrier cred
  // deliberately cannot create a consumer). The registry threads the scanner's closed ops.
  const breg = await openLifecycleRegistry(
    barrier.nc, space, makeLedgerScannerOverConnection(writer.nc, space), makeRecordsScannerOverConnection(writer.nc, space),
  );
  check("ALLOWED: the barrier connection binds + shape-proves both stores (STREAM.INFO)", true);

  // ---- E1. intent discovery baseline: empty, and session release pins are skipped ----
  check("enumerateOperationIntents on a fresh space sees no intents", (await enumerateOperationIntents(breg)).length === 0);
  // Planted through the WRITER (the session ledger's side of the `stage.` family): the barrier
  // profile deliberately cannot write multi-segment stage keys (see the DENIED check below).
  await registryStores(wreg).authKv.put("stage.session.sess1.c", new TextEncoder().encode(JSON.stringify({ kid: "k", party: "c" })));
  check("a multi-segment stage.session release pin is NOT an operation intent", (await enumerateOperationIntents(breg)).length === 0);

  // ---- C. GRANT SUFFICIENCY: the full takeover barrier over the barrier profile ----
  const evicted: string[] = [];
  const op1 = mintLifecycleUid();
  const res = await runAgentTakeoverBarrier(breg, { owner: OWNER, actor: "worker1", lifecycleUid: uid1, opId: op1 }, { evictPrincipal: okEvictor(evicted) });
  check("the FULL takeover barrier completes over the barrier grant profile", res.toEpoch === 2 && res.toGeneration === 2, res);
  check("the barrier revoked the incarnation's root credential row", res.revokedRows === 1, res.revokedRows);
  check("the barrier verified-evicted the alias principal", evicted.includes(`${OWNER}.worker1`), evicted);
  const rowEntry = await registryStores(wreg).authKv.get(credRowKey(uid1, cred1));
  check("the root credential row reads revoked after the barrier", parseLedgerRow(rowEntry!.value, credRowKey(uid1, cred1)).state === "revoked");
  const gate1 = await observeGate(breg, uid1);
  check("the issuance gate reopened at the successor generation", gate1?.row.state === "open" && gate1.row.generation === 2, gate1?.row);
  const head1 = await readLifecycleHeadForOperation(breg, OWNER, "worker1");
  check("the head advanced to epoch 2 with the operation stamped", head1?.mapping.processEpoch === 2 && head1.mapping.lastTakeoverOpId === op1, head1?.mapping);
  // C1 (panel HIGH, all lanes): the takeover's epoch CAS CLEARS currentCredentialId (which named
  // the now-revoked root). Leaving it set permanently wedges the successor mint. Proven load-bearing:
  // the head's root slot is absent, and a fresh-root mint for the SAME lifecycle then succeeds (the
  // old bug returned permission-denied here).
  check("C1: the head no longer names the revoked root credential after the takeover (slot cleared)",
    head1?.mapping.currentCredentialId === undefined, head1?.mapping);
  const { credentialId: cred1b } = await ensureRootCredential(wreg, { owner: OWNER, actor: "worker1", lifecycleUid: uid1, managerInstance: "smoke" });
  check("C1: a successor root mint for the same lifecycle SUCCEEDS after the takeover (no wedge)",
    typeof cred1b === "string" && cred1b !== cred1, { cred1, cred1b });
  const head1b = await readLifecycleHeadForOperation(breg, OWNER, "worker1");
  check("C1: the head now names the FRESH successor root credential", head1b?.mapping.currentCredentialId === cred1b, head1b?.mapping);

  // ---- E2. the completed operation's intent is discoverable (and correctly attributed) ----
  const intents = await enumerateOperationIntents(breg);
  check("enumerateOperationIntents sees the takeover intent with its coordinates", intents.length === 1 && intents[0].opId === op1 && intents[0].kind === "takeover" && intents[0].lifecycleUid === uid1, intents);

  // ---- D. GRANT CONFINEMENT ----
  const bkvm = new Kvm(barrier.nc);
  const authKvB = await bkvm.open(epAuthBucket(space));
  const recKvB = await bkvm.open(recordsBucket(space));
  const enc = new TextEncoder();
  check("DENIED: a bysrc. lineage WRITE (mint keys are not the barrier's)", (await denied(() => authKvB.put(`bysrc.k.i.${uid1}.x`, enc.encode("{}")))) === "denied");
  check("DENIED: a srcgate. WRITE (handle revocation is not this slice's grant)", (await denied(() => authKvB.put("srcgate.k.i", enc.encode("{}")))) === "denied");
  check("DENIED: a session. WRITE (session reconcile is an injected seam)", (await denied(() => authKvB.put("session.s1", enc.encode("{}")))) === "denied");
  check("DENIED: a multi-segment stage.session pin WRITE (the barrier's stage row is one-token stage.*)", (await denied(() => authKvB.put("stage.session.sess9.c", enc.encode("{}")))) === "denied");
  check("DENIED: a records uid. reservation WRITE", (await denied(() => recKvB.put(`uid.${mintLifecycleUid()}`, enc.encode("{}")))) === "denied");
  check("DENIED: STREAM.CREATE (the barrier never provisions stores)", (await denied(() => barrier!.nc.request(`$JS.API.STREAM.CREATE.FORGED_${space}`, enc.encode(JSON.stringify({ name: `FORGED_${space}`, subjects: [`forged.${space}`] })), { timeout: 1500 }))) === "denied");
  check("DENIED: CONSUMER.CREATE on the RECORDS stream (enumeration is auth-store-only)", (await denied(() => barrier!.nc.request(`$JS.API.CONSUMER.CREATE.KV_${recordsBucket(space)}.probe${Date.now() % 1000}`, enc.encode(JSON.stringify({ stream_name: `KV_${recordsBucket(space)}`, config: { ack_policy: "none" } })), { timeout: 1500 }))) === "denied");
  // 46e778f RE-VERIFY (security/fact/distsys/freelance, unanimous HIGH): the barrier holds NO
  // auth-stream CONSUMER.CREATE at all — a create-request BODY is not subject-ACL confinable, so
  // ANY create grant admits a `durable_name` + PUSH `deliver_subject` consumer that exports every
  // current/future auth row and SURVIVES this connection + JWT revoke (nats-server#8274). Bare and
  // legacy DURABLE.CREATE stay denied, AND the exact exploit — the previously-ALLOWED EXTENDED form
  // (matching name token + full auth-bucket filter) with a durable + foreign-deliver body — is now
  // denied. The family enumeration the barrier actually runs (via the SEPARATE sealed auth-ledger
  // scanner, not this barrier credential) proved sufficient at section C (`revokedRows === 1`
  // requires that scan to have worked while THIS credential holds no create at all).
  const authStream = `KV_${epAuthBucket(space)}`;
  check("DENIED: a BARE CONSUMER.CREATE on the auth stream (no pinned filter => body-selectable)",
    (await denied(() => barrier!.nc.request(`$JS.API.CONSUMER.CREATE.${authStream}`, enc.encode(JSON.stringify({ stream_name: authStream, config: { ack_policy: "none" } })), { timeout: 1500 }))) === "denied");
  check("DENIED: a legacy DURABLE.CREATE on the auth stream",
    (await denied(() => barrier!.nc.request(`$JS.API.CONSUMER.DURABLE.CREATE.${authStream}.persist${Date.now() % 1000}`, enc.encode(JSON.stringify({ stream_name: authStream, config: { durable_name: "persist", ack_policy: "none" } })), { timeout: 1500 }))) === "denied");
  const exploitName = `evil${Date.now() % 1000}`;
  const exploitFilter = `$KV.${epAuthBucket(space)}.>`;
  check("DENIED: the EXACT EXPLOIT — EXTENDED create (matching name+filter) with a DURABLE + PUSH body (persistent auth-row exporter)",
    (await denied(() => barrier!.nc.request(
      `$JS.API.CONSUMER.CREATE.${authStream}.${exploitName}.${exploitFilter}`,
      enc.encode(JSON.stringify({ stream_name: authStream, config: { name: exploitName, durable_name: exploitName, filter_subject: exploitFilter, deliver_subject: `attacker.exfil.${space}`, deliver_policy: "all", ack_policy: "none" } })),
      { timeout: 1500 }))) === "denied");
  // No surviving consumer: a WRITER-side (allow-all) INFO confirms the exploit left nothing behind
  // — the denial is at publish, so no durable exporter can persist.
  check("no exploit consumer survives on the auth stream (denied at publish, nothing created)",
    (await rejects(() => jetstreamManager(writer!.nc).then((m) => m.consumers.info(authStream, exploitName)))).length > 0);

  // The barrier holds NO consumer verbs at all — not even against the SEALED scanner's own consumer
  // name (`cotal-ledger-scan`): it can neither inspect, drain, nor delete the sealed scanner's read.
  // (The scanner's CREATE/INFO/NEXT/DELETE live on its own separate credential, never this one.)
  const SCAN_NAME = "cotal-ledger-scan";
  check("DENIED: foreign CONSUMER.INFO on the sealed scanner's consumer name",
    (await denied(() => barrier!.nc.request(`$JS.API.CONSUMER.INFO.${authStream}.${SCAN_NAME}`, enc.encode(""), { timeout: 1500 }))) === "denied");
  check("DENIED: foreign CONSUMER.DELETE on the sealed scanner's consumer name",
    (await denied(() => barrier!.nc.request(`$JS.API.CONSUMER.DELETE.${authStream}.${SCAN_NAME}`, enc.encode(""), { timeout: 1500 }))) === "denied");
  check("DENIED: foreign CONSUMER.MSG.NEXT on the sealed scanner's consumer name",
    (await denied(() => barrier!.nc.request(`$JS.API.CONSUMER.MSG.NEXT.${authStream}.${SCAN_NAME}`, enc.encode(JSON.stringify({ batch: 1, no_wait: true })), { timeout: 1500 }))) === "denied");

  // ---- F. BOOT CRASH-RESUME through the real plane ----
  const uid2 = mintLifecycleUid();
  await ensureRootCredential(wreg, { owner: OWNER, actor: "worker2", lifecycleUid: uid2, managerInstance: "smoke" });
  const wedgeOp = mintLifecycleUid();
  const wedgeMsg = await rejects(() => runAgentTakeoverBarrier(breg, { owner: OWNER, actor: "worker2", lifecycleUid: uid2, opId: wedgeOp }, { evictPrincipal: failEvictor }));
  check("a takeover whose eviction cannot verify THROWS (fail-closed)", wedgeMsg.length > 0, wedgeMsg.slice(0, 80));
  const wedged = await observeGate(breg, uid2);
  check("the wedged gate stays FROZEN by the crashed operation", wedged?.row.state === "frozen" && wedged.row.op?.opId === wedgeOp, wedged?.row);

  // A boot whose eviction STILL fails comes up anyway — the alias stays frozen, loudly.
  const lines: string[] = [];
  const planeStillWedged = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: (l) => lines.push(l), probeEvictor: failEvictor });
  await planeStillWedged.close();
  const stillFrozen = await observeGate(breg, uid2);
  check("a boot with failing eviction still comes up; the alias stays frozen (fail-closed)", stillFrozen?.row.state === "frozen" && stillFrozen.row.op?.opId === wedgeOp, stillFrozen?.row);
  check("the failed resume is LOUD in the service log", lines.some((l) => l.includes(`resuming takeover ${wedgeOp}`) && l.includes("FAILED")), lines);

  // The next boot, with eviction verifying, finishes the owed operation before answering.
  const resumeEvicted: string[] = [];
  const planeResumed = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: quiet, probeEvictor: okEvictor(resumeEvicted) });
  await planeResumed.close();
  const resumedGate = await observeGate(breg, uid2);
  const resumedHead = await readLifecycleHeadForOperation(breg, OWNER, "worker2");
  check("the next boot RESUMES the owed takeover: gate reopened at the successor generation", resumedGate?.row.state === "open" && resumedGate.row.generation === 2, resumedGate?.row);
  check("the resumed takeover advanced the epoch and stamped its op", resumedHead?.mapping.processEpoch === 2 && resumedHead.mapping.lastTakeoverOpId === wedgeOp, resumedHead?.mapping);
  check("the resume verified-evicted the alias principal", resumeEvicted.includes(`${OWNER}.worker2`), resumeEvicted);

  // ---- F2. BOOT CRASH-RESUME of a RETIREMENT through the real plane (#29 piece 4) ----
  // Stage a mid-crash retirement exactly like the takeover wedge: containment eviction fails,
  // the gate stays frozen by the op, the durable intent survives. The endpoint list is empty
  // (no pools for this alias), so the resume exercises the full rail EXCEPT the cleaner step:
  // drain (zero obligations via the sealed records scanner), the FRONTIER record write on the
  // REAL barrier credential (the `frontier.*` grant row, denied before piece 4), and both
  // terminals.
  const uid3 = mintLifecycleUid();
  await ensureRootCredential(wreg, { owner: OWNER, actor: "worker3", lifecycleUid: uid3, managerInstance: "smoke" });
  const unreached = (what: string) => async (): Promise<never> => { throw new Error(`${what} must not be reached while staging the wedge`); };
  const wedgeDeps = (evict: EvictPrincipal): RetirementDeps => ({
    evictPrincipal: evict,
    drainTargetObligations: unreached("drain"),
    openCleaner: unreached("openCleaner"), retireCleanerCredential: unreached("retireCleanerCredential"),
    openExecutor: unreached("openExecutor"), retireExecutorCredential: unreached("retireExecutorCredential"),
    now: Date.now,
  });
  const retireOp = mintLifecycleUid();
  // Production frontier set: EPF + EPW (the normative retirement contract, retirement-barrier.smoke
  // uses these). Step 6 does STREAM.INFO on each over the REAL barrier credential, so this proves
  // authorityBarrierGrants carries their INFO rows (the prior records-only F2 masked the gap).
  const retireArgs = { owner: OWNER, actor: "worker3", lifecycleUid: uid3, opId: retireOp, frontierStreams: [epfStreamName(space), epwStreamName(space)] };
  const retireWedgeMsg = await rejects(() => runAgentRetirementBarrier(breg, retireArgs, wedgeDeps(failEvictor)));
  check("a retirement whose eviction cannot verify THROWS (fail-closed)", retireWedgeMsg.length > 0, retireWedgeMsg.slice(0, 80));
  const retireWedged = await observeGate(breg, uid3);
  check("the wedged retirement gate stays FROZEN by the crashed op", retireWedged?.row.state === "frozen" && retireWedged.row.op?.opId === retireOp, retireWedged?.row);

  const retireLines: string[] = [];
  const planeRetireWedged = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: (l) => retireLines.push(l), probeEvictor: failEvictor });
  await planeRetireWedged.close();
  check("a boot with failing eviction leaves the retirement frozen and is LOUD",
    (await observeGate(breg, uid3))?.row.state === "frozen"
    && retireLines.some((l) => l.includes(`resuming retirement ${retireOp}`) && l.includes("FAILED")), retireLines);

  const retireEvicted: string[] = [];
  const retireResumeLines: string[] = [];
  const planeRetireResumed = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: (l) => retireResumeLines.push(l), probeEvictor: okEvictor(retireEvicted) });
  await planeRetireResumed.close();
  const retiredGate = await observeGate(breg, uid3);
  const retiredHead = await readLifecycleHeadForOperation(breg, OWNER, "worker3");
  check("the next boot RESUMES the owed retirement: gate terminal under the op (never reopened)",
    retiredGate?.row.state === "retired" && retiredGate.row.op?.opId === retireOp, retiredGate?.row);
  check("the head is terminal `retired` (the alias is replaceable now)", retiredHead?.mapping.state === "retired", retiredHead?.mapping);
  {
    const fr = await registryStores(breg).recordsKv.get(recordAtomicKey(RETIREMENT_FRONTIER, [uid3]));
    const frontier = fr && fr.operation === "PUT" ? JSON.parse(new TextDecoder().decode(fr.value)) as { opId: string; streams: Record<string, number> } : undefined;
    check("the FRONTIER record was written by the resume over the REAL barrier credential (frontier.* write + EPF/EPW STREAM.INFO)",
      frontier !== undefined && frontier.opId === retireOp
      && Object.keys(frontier.streams).sort().join() === [epfStreamName(space), epwStreamName(space)].sort().join(), frontier);
  }
  check("the resumed retirement revoked the family and verified-evicted the alias principal",
    retireEvicted.includes(`${OWNER}.worker3`)
    && retireResumeLines.some((l) => l.includes(`resumed retirement ${retireOp}`)), { retireEvicted, retireResumeLines });

  // ---- F3. the assembled drain fails CLOSED + OPERATOR-legible on unmaterialized accepted work
  // (#29 HIGH 1 scoped narrow): the production drain holds no records-write authority, so an
  // accepted obligation whose route was never materialized cannot be reconciled here. The resume
  // must leave the alias FROZEN (not lost) with an operator-legible message, not the mediator's
  // developer-vocabulary throw. Real plane, real mediator profile. ----
  const uid4 = mintLifecycleUid();
  await ensureRootCredential(wreg, { owner: OWNER, actor: "worker4", lifecycleUid: uid4, managerInstance: "smoke" });
  {
    // Seed an ACCEPTED effects obligation under the retiring target, with no completion marker
    // (unmaterialized), through the real mediator profile + the plane's sealed records scanner.
    const recScanner = makeRecordsScannerOverConnection(writer.nc, space);
    const EP = "manager";
    const med = await openAdmissionMediator(writer.nc, space, EP, { recordsScanner: recScanner });
    const caller = { owner: OWNER, actor: "acaller", uid: "a".repeat(26) };
    const target = { owner: OWNER, actor: "worker4", lifecycleUid: uid4 };
    const req = mediatedRequestFromSubject(`cotal.${space}.epj.${EP}.admit.${caller.owner}.${caller.actor}.${caller.uid}`);
    const fpAcc = contractDigest({ id: "acc001" });
    const got = await obtainEpfObligation(med, req, { target, id: "acc001", fingerprint: fpAcc, sourceSeq: 1, route: "effects" });
    // Forge the acceptance decision fact the accepted row derives from (else the drain hits a
    // corruption check before reconcileAcceptedRoute); route effects, no completion marker.
    const D = contractDigest({ probe: true });
    const from = { id: `${caller.owner}.${caller.actor}`, name: "c" };
    const decFact = {
      v: 1, id: "acc001", decision: "accepted", fingerprint: fpAcc,
      request: { v: 1, id: "acc001", op: { endpoint: EP, command: "run", inputDigest: D, outputDigest: D }, class: "journal", replyExpected: false, deadlineMs: 5000, args: {}, from, target },
      caller: { id: from.id, lifecycleUid: caller.uid }, contractDigests: { input: D, output: D },
      authzDecision: { revision: 1, epoch: 1 }, route: "effects", sourceSeq: 1, ts: 1, target,
    };
    const decSubject = epfSubject(space, EP, ["dec", caller.owner, caller.actor, caller.uid, "acc001"]);
    if (!(await publishFactCreateOnly(jetstream(writer.nc), decSubject, new TextEncoder().encode(JSON.stringify(decFact)))).won) throw new Error("acceptance forge lost");
    await updateRecordEntry(registryStores(wreg).recordsKv, got.key, { ...got.row, state: "accepted" }, got.revision); // accepted, unmaterialized (no done marker)
  }
  const retireOp4 = mintLifecycleUid();
  const wedge4 = await rejects(() => runAgentRetirementBarrier(breg, {
    owner: OWNER, actor: "worker4", lifecycleUid: uid4, opId: retireOp4,
    frontierStreams: [epfStreamName(space), epwStreamName(space)],
  }, wedgeDeps(failEvictor)));
  check("the retirement wedges at eviction with the accepted obligation still pending", wedge4.length > 0, wedge4.slice(0, 80));

  // F3 (reworked for §13.8 option (i)): the resume no longer freezes on in-flight accepted
  // EFFECTS work — the per-op canceller terminalizes it with the first-terminal-wins CANCELLED
  // union member on the SAME completion coordinate, and the retirement COMPLETES.
  const drainLines: string[] = [];
  const planeDrainWedged = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: (l) => drainLines.push(l), probeEvictor: okEvictor([]) });
  await planeDrainWedged.close();
  check("the resume gets past eviction and CANCELS the in-flight accepted EFFECTS work (the retirement COMPLETES)",
    (await readLifecycleHeadForOperation(breg, OWNER, "worker4"))?.mapping.state === "retired"
    && drainLines.some((l) => l.includes("the in-flight effect was cancelled by this retirement")),
    drainLines.filter((l) => l.includes("drain-repair") || l.includes("retirement")));
  check("no freeze face and no stale build pointer fire for a cancellable effect",
    !drainLines.some((l) => l.includes("FROZEN, not lost") || l.includes("#29") || l.includes("commit-applier") || l.includes("cancelEffectsRoute was given")), drainLines);
  {
    const effSubject = epfEffectSubject(space, "manager", { owner: OWNER, actor: "acaller", uid: "a".repeat(26) }, "acc001");
    const marker = await readLastFact(registryStores(wreg).jsm, epfStreamName(space), effSubject);
    const parsed = marker === undefined ? undefined : parseEffectFact(marker, effSubject);
    const cancelled = parsed !== undefined && "cancelled" in parsed
      ? (parsed as { cancelled: { opId: string; target: { lifecycleUid: string } } }).cancelled : undefined;
    check("the completion coordinate carries the CANCELLED union member bound to acceptance + target + retirement op (never a forged success)",
      cancelled !== undefined && cancelled.opId === retireOp4 && cancelled.target.lifecycleUid === uid4, parsed);
  }

  // ---- F4. the CONFINED drain repairers AUTO-COMPLETE covered accepted work over the REAL
  // per-op reduced credentials (#29 HIGH 1 functional closure): an accepted SELF commit that
  // never landed re-applies (guarded create at its pinned base) and an accepted POOL route that
  // never enqueued re-materializes from the mediator-derived CLOSED repair command — the
  // retirement then COMPLETES on resume instead of freezing. Real plane, real broker ACLs on the
  // per-repair exact-coordinate credentials. ----
  const uid5 = mintLifecycleUid();
  await ensureRootCredential(wreg, { owner: OWNER, actor: "worker5", lifecycleUid: uid5, managerInstance: "smoke" });
  const F4_COMMIT_KEY = `goal.manager.${OWNER}.bcaller.${"b".repeat(26)}.g00001.spec`;
  const f4Desired = { probe: "f4", v: 1 };
  const F4_POOL = "workpool";
  const f4Caller = { owner: OWNER, actor: "bcaller", uid: "b".repeat(26) };
  {
    const recScanner = makeRecordsScannerOverConnection(writer.nc, space);
    const EP = "manager";
    const med = await openAdmissionMediator(writer.nc, space, EP, { recordsScanner: recScanner });
    const target = { owner: OWNER, actor: "worker5", lifecycleUid: uid5 };
    const req = mediatedRequestFromSubject(`cotal.${space}.epj.${EP}.admit.${f4Caller.owner}.${f4Caller.actor}.${f4Caller.uid}`);
    // (a) the accepted SELF row whose commit never landed (crash after accept, before the write).
    const selfGot = await obtainSelfObligation(med, req, {
      target, id: "self0001",
      commit: {
        commitKey: F4_COMMIT_KEY, commitBaseRevision: 0,
        commitValue: { enc: "b64u", bytes: Buffer.from(JSON.stringify(f4Desired)).toString("base64url") },
        commitDigest: contractDigest(f4Desired),
      },
    });
    await acceptSelfObligation(med, selfGot.proof);
    // (b) the accepted POOL row whose enqueue never landed (crash before enqueue), with the
    // durable acceptance decision the mediator derives the repair from.
    const fpP = contractDigest({ id: "pool0001" });
    const gotP = await obtainEpfObligation(med, req, { target, id: "pool0001", fingerprint: fpP, sourceSeq: 2, route: `pool.${F4_POOL}` });
    const D2 = contractDigest({ probe: "f4p" });
    const from2 = { id: `${f4Caller.owner}.${f4Caller.actor}`, name: "c" };
    const decFact2 = {
      v: 1, id: "pool0001", decision: "accepted", fingerprint: fpP,
      request: { v: 1, id: "pool0001", op: { endpoint: EP, command: "run", inputDigest: D2, outputDigest: D2 }, class: "journal", replyExpected: false, deadlineMs: 5000, args: {}, from: from2, target },
      caller: { id: from2.id, lifecycleUid: f4Caller.uid }, contractDigests: { input: D2, output: D2 },
      authzDecision: { revision: 1, epoch: 1 }, route: `pool.${F4_POOL}`, workExpiry: Date.now() + 300_000, sourceSeq: 2, ts: 1, target,
    };
    const decSubject2 = epfSubject(space, EP, ["dec", f4Caller.owner, f4Caller.actor, f4Caller.uid, "pool0001"]);
    if (!(await publishFactCreateOnly(jetstream(writer.nc), decSubject2, new TextEncoder().encode(JSON.stringify(decFact2)))).won) throw new Error("pool acceptance forge lost");
    await updateRecordEntry(registryStores(wreg).recordsKv, gotP.key, { ...gotP.row, state: "accepted" }, gotP.revision);
    // Provision the pool durable the way the real provisioner would (the pool carries accepted
    // work, so its consumer exists): #F now discovers `workpool` from the accepted obligation and
    // the terminal cleaner binds this PRE-CREATED durable to settle the re-enqueued item. Before
    // #F the cleaner ran zero times (no discovered pool), so the missing durable was never exercised.
    await (await jetstreamManager(writer.nc)).consumers.add(epwStreamName(space), poolConsumerConfig(space, EP, F4_POOL));
  }
  const retireOp5 = mintLifecycleUid();
  const wedge5 = await rejects(() => runAgentRetirementBarrier(breg, {
    owner: OWNER, actor: "worker5", lifecycleUid: uid5, opId: retireOp5,
    frontierStreams: [epfStreamName(space), epwStreamName(space)],
  }, wedgeDeps(failEvictor)));
  check("F4: the retirement wedges at eviction with covered accepted work still pending", wedge5.length > 0, wedge5.slice(0, 80));
  const repairLines: string[] = [];
  const planeRepair = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: (l) => repairLines.push(l), probeEvictor: okEvictor([]) });
  await planeRepair.close();
  {
    const committed = await readRecordLeader(registryStores(wreg).jsm, space, F4_COMMIT_KEY);
    check("F4: the per-op COMMIT APPLIER landed the accepted self-commit (guarded create, pinned digest)",
      committed !== undefined && contractDigest(committed.value) === contractDigest(f4Desired), committed?.value);
    // The reconciler RE-ENQUEUED the item (proven by its log line) and the terminal cleaner then
    // SETTLED it: #F discovers `workpool` from the accepted obligation and the cleaner re-binds the
    // live item to THIS retiring target (`retired`, regardless of its still-live workExpiry) and
    // ACKs it out of the WorkQueue. So the correct end-state is a `retired` wrk terminal, not a
    // still-enqueued item (before #F the cleaner ran zero times and the item lingered — that was
    // the "bare live EPW treated as terminal" bug #F closes).
    const poolRef = { endpoint: "manager", pool: F4_POOL, acceptance: { owner: f4Caller.owner, actor: f4Caller.actor, uid: f4Caller.uid, id: "pool0001" } };
    const wrkRaw = await readLastFact(registryStores(wreg).jsm, epfStreamName(space), workTerminalSubject(space, poolRef));
    const wrk = wrkRaw === undefined ? undefined : parseWorkTerminalFact(wrkRaw, workTerminalSubject(space, poolRef), poolRef);
    check("F4: the per-op POOL RECONCILER re-enqueued the mediator's closed repair, and the cleaner settled it `retired`",
      wrk !== undefined && wrk.disposition === "retired" && repairLines.some((l) => l.includes("re-enqueued the accepted pool item")), { wrk, reenq: repairLines.filter((l) => l.includes("re-enqueued")) });
    check("F4: the retirement COMPLETED on resume (head retired) - covered accepted work no longer freezes the alias",
      (await readLifecycleHeadForOperation(breg, OWNER, "worker5"))?.mapping.state === "retired"
      && repairLines.some((l) => l.includes("applied the accepted self-commit"))
      && repairLines.some((l) => l.includes("re-enqueued the accepted pool item")), repairLines.filter((l) => l.includes("drain-repair")));
  }

  // ---- G. the delivery-admin eviction seam fails CLOSED with no daemon on the rail ----
  const seam = makeDeliveryAdminEvictor({ space, server: SERVERS, dataAccount, log: quiet });
  const seamRes = await seam(`${OWNER}.worker1`);
  check("no delivery daemon => verifiedGone:false (the barrier would stay frozen)", seamRes.verifiedGone === false && seamRes.scanComplete === false, seamRes);
  check("the seam's failure carries an honest note", typeof seamRes.note === "string" && seamRes.note.length > 0, seamRes.note);

  await checkRootMintAcrossTakeover(wreg, breg);
  await checkRootRenewalAcrossTakeover(wreg, breg, await openConnectReader(writer.nc, space));
  await checkRootRenewalAgainstRowMovement(wreg);
  await checkRootRenewalAfterParentLoss(wreg);
  await checkRootMintRetryGuards(wreg, breg, wedgeDeps(okEvictor([])));

  // ---- E3. a garbled intent poisons the store LOUDLY (last: it breaks later enumerations) ----
  await registryStores(breg).authKv.put(`stage.${mintLifecycleUid()}`, enc.encode(JSON.stringify({ kind: "weird" })));
  const poisonMsg = await rejects(() => enumerateOperationIntents(breg));
  check("an unknown-kind operation intent THROWS (closed set; garbled state never drives a barrier)", poisonMsg.includes("unknown kind"), poisonMsg.slice(0, 100));

  console.log(`\nBARRIER-PLANE SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
  if (fail) process.exitCode = 1;
} catch (e) {
  fail++;
  console.error("  ✗ smoke crashed:", e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
} finally {
  await barrier?.close().catch(() => {});
  await writer?.close().catch(() => {});
  srv.kill();
  await awaitExit(srv);
  rmSync(tmp, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}
