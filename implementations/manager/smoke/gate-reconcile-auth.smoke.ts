/**
 * Cotal #391 — GUARDED GATE RECONCILIATION live smoke.
 *
 * Proves the keyed exit from an issuance gate left FROZEN by a crashed re-registration whose
 * freeze-holder is dead, and — the part that actually matters for a recovery path — proves it
 * REFUSES every state whose repair would be unsafe, naming WHICH condition refused.
 *
 * THE RESIDUE IS BUILT FOR REAL, NOT ASSEMBLED. State written from scratch cannot exercise a defect
 * that only exists in state written earlier, so each cell provisions a real gate, stages a real
 * `epcred` family row through the shipped gate adapter, and then drives the SHIPPED
 * `endpointRegistrationBarrier.freeze()` and ABANDONS the op — the crashed-restart residue written
 * by the same writer a real crash uses. No hand-written frozen row appears anywhere in this file.
 *
 * THE LIVENESS VERDICTS ARE REAL TOO. The probe under test is core's `observePrincipalLiveness`
 * over a REAL `$SYS` CONNZ observer against a REAL broker:
 *   - LIVE   = a real static-minted connection, open, attributed by its `principal:` tag;
 *   - GONE   = that same connection closed, proven absent by a complete single-server sweep;
 *   - UNKNOWN = a REAL under-report — a blind observer with no CONNZ grant, so the scan request is
 *     broker-denied and zero replies come back (the technique `evict-live-auth.smoke.ts` pins).
 * Only the daemon-unreachable cell is injected, because "the rail is down" is not something a
 * healthy broker can be asked to produce.
 *
 * WHAT IS UNDER TEST:
 *   implementations/manager/src/reconcile-gate.ts   — the guard, its order, and the named refusals
 *   implementations/manager/src/holder-liveness.ts  — the reply → verdict mapping (echo-bound)
 *   packages/core/src/evict.ts                      — observePrincipalLiveness + the shared sweep
 *
 * MUTATION TARGET (`pnpm mutation-proof`): turning verify-dead into assume-dead-on-timeout — e.g.
 * making `observePrincipalLiveness` return "gone" where it returns "unknown", or making the
 * reconciler proceed on a non-`gone` verdict — MUST redden the named cell
 * "REFUSAL 2 (unknown holder)". The dead-holder cell is its inverse control: it must stay green,
 * so a mutation that simply breaks everything is not mistaken for a killed mutation.
 *
 * COTAL_HOME-free; kills only the nats-server it starts, by exact PID (never pkill).
 * Run: npx tsx implementations/manager/smoke/gate-reconcile-auth.smoke.ts   (needs nats-server on PATH)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import {
  createSpaceAuth, isReachable, mintCreds, newIdentity, serverConfig, setupSpaceStreams,
  mintMembershipObserverCreds, mintConnectionEvictorCreds,
  principalKey, standaloneConnectOpts, epAuthBucket, recordsBucket, DEV_OWNER,
  provisionEndpointGateOpen, serveIssuanceGateKv, endpointRegistrationBarrier,
  epgateKey, parseEndpointGate, evictDeniedPrincipal, evictDeniedPrincipals, observePrincipalLiveness, mintLifecycleUid,
  MEMBERSHIP_INBOX_PREFIX,
  loadEndpointRepairCursor, addAccountRevocations, mintClaimsUpdaterCreds, pushAccountClaim, accountRevocations, credsClaims, stripSpaceAuth,
} from "@cotal-ai/core";
import {
  REVOCATION_PRUNE_MARGIN_SEC, authDir, brokerRevocationForManager, createManagerInstanceIdentity, getSpaceAuth, loadManagerInstanceIdentity,
  membershipObserverCredsKey, readAppliedClaim, recordSingleUseKey, retainSystemSigningSeed, saveSpaceAuth, spaceSegment, workspaceSecretStore, writeAppliedClaim,
} from "@cotal-ai/workspace";
import { managerRepairStep } from "../src/manager-broker-step.js";
import { holderLivenessFromReply } from "../src/holder-liveness.js";
import { GateReconcileRefused, reconcileEndpointGate, type GateReconcileCondition, type HolderLiveness } from "../src/reconcile-gate.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

// ---------------------------------------------------------------------------
// FIRST ACTION, BEFORE ANY WORK: this smoke provisions credentials, revokes rows, and KICKs live
// connections. It must never be able to do that to the real mesh, so the live host is refused here
// — at the top, unconditionally — rather than trusted to be absent from the environment.
// ---------------------------------------------------------------------------
const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const LIVE_HOSTS = ["broker.cotal.ai"];
for (const host of LIVE_HOSTS) {
  if (SERVERS.includes(host)) {
    console.error(`✗ REFUSING TO RUN: the broker URL "${SERVERS}" names the live host "${host}". This smoke evicts connections and revokes credentials; it runs against ephemeral brokers only.`);
    process.exit(1);
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(COTAL_SERVER|COTAL_SERVERS|NATS_URL|COTAL_BROKER)$/.test(k) && typeof v === "string" && v.includes(host)) {
      console.error(`✗ REFUSING TO RUN: ${k}="${v}" names the live host "${host}". Ephemeral brokers from scratch dirs only.`);
      process.exit(1);
    }
  }
}
if (!/^nats:\/\/(127\.0\.0\.1|localhost):/.test(SERVERS)) {
  console.error(`✗ REFUSING TO RUN: "${SERVERS}" is not a loopback ephemeral broker.`);
  process.exit(1);
}

const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SWEEP = { maxWaitMs: 1500, settleMs: 200, maxVerifyRounds: 3 } as const;
const ENDPOINT = "manager";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};

/** Run the reconciler and report WHICH guard refused (or that it succeeded) — every cell asserts on
 *  this, so "it refused" can never be mistaken for "it refused for the right reason". */
const attempt = async (
  args: Parameters<typeof reconcileEndpointGate>[0],
): Promise<{ ok: true; report: Awaited<ReturnType<typeof reconcileEndpointGate>> } | { ok: false; condition: GateReconcileCondition | "threw"; message: string }> => {
  try {
    return { ok: true, report: await reconcileEndpointGate(args) };
  } catch (e) {
    if (e instanceof GateReconcileRefused) return { ok: false, condition: e.condition, message: e.message };
    return { ok: false, condition: "threw", message: (e as Error).message };
  }
};

// ---------- a real auth broker from a scratch dir ----------
const space = `gate391-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
// The two SYSTEM-account creds must be minted NOW: the in-memory $SYS signing seed is the only
// window in which they can be. The observer is what makes the liveness verdicts real.
const observerCreds = await mintMembershipObserverCreds(auth, newIdentity());
const evictorCreds = await mintConnectionEvictorCreds(auth, newIdentity());

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(
  join(dir, "server.conf"),
  serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }),
);
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);
const awaitExit = (proc: ReturnType<typeof spawn>, timeoutMs = 3000): Promise<void> =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", () => resolve());
    setTimeout(resolve, timeoutMs);
  });

let observerNc: NatsConnection | undefined, evictorNc: NatsConnection | undefined;
const holderConns: NatsConnection[] = [];
const execConns: NatsConnection[] = [];

try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`the ephemeral broker did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const recNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "provisioner"), tls: false }), maxReconnectAttempts: 0 });
  execConns.push(recNc);
  const recordsKv = await new Kvm(recNc).open(recordsBucket(space));

  // The `endpoint-serve-executor` cred is KEY-PINNED to one (endpoint, instanceId) — its KV write
  // grants name that instance's gate key and credential-family prefix and nothing else. So each
  // coordinate gets its own executor connection, exactly as the CLI command mints one for the
  // single instance the operator names. (Using one wide connection here would have tested a
  // credential the product never issues.)
  const execFor = async (instanceId: string): Promise<KV> => {
    const creds = await mintCreds(auth, newIdentity(), "endpoint-serve-executor", {
      endpointServeExecutor: { endpoint: ENDPOINT, instanceId },
    });
    const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    execConns.push(nc);
    return await new Kvm(nc).open(epAuthBucket(space));
  };

  observerNc = await connect({
    servers: SERVERS, authenticator: credsAuthenticator(enc(observerCreds)),
    inboxPrefix: MEMBERSHIP_INBOX_PREFIX, maxReconnectAttempts: 0,
  });
  evictorNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(evictorCreds)), maxReconnectAttempts: 0 });

  // ---------- the REAL probe under test, wired exactly as the command wires it ----------
  // core's observePrincipalLiveness → the shipped reply→verdict mapping. A mutation to either is a
  // mutation to what these cells assert.
  const realProbe = (observer: NatsConnection) => async (principal: string): Promise<HolderLiveness> =>
    holderLivenessFromReply(await observePrincipalLiveness(observer, auth.account.pub, principal, SWEEP), principal);
  const realEvict = async (principals: readonly string[]): Promise<boolean[]> =>
    (await evictDeniedPrincipals(observerNc!, evictorNc!, auth.account.pub, principals, SWEEP)).map((r) => r.verifiedGone);

  /**
   * Build the crashed-restart residue FOR REAL at a fresh coordinate, and (optionally) leave a live
   * connection holding the freeze-holder principal.
   *
   * Order matters and mirrors the real crash: provision the gate open → stage a real family row
   * through the shipped gate adapter → the SHIPPED barrier freezes it → the op is ABANDONED. What
   * remains is `frozen` under a `registration` op, written by the barrier's own freeze CAS.
   */
  const buildResidue = async (opts: { holderLive: boolean }): Promise<{ instanceId: string; principal: string; kv: KV; conn?: NatsConnection }> => {
    const instanceId = mintLifecycleUid();
    const actor = `h${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const principal = principalKey(DEV_OWNER, actor).key;
    const kv = await execFor(instanceId);

    await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal });
    // A real family row, staged through the shipped adapter (which round-trips it through the
    // consuming parser), so enumerate/revoke below act on a genuine `epcred` row.
    const gate = serveIssuanceGateKv(kv, space, { endpoint: ENDPOINT, instanceId });
    await gate.stage({
      credentialId: mintLifecycleUid(),
      credentialKey: "", holderPrincipal: principal, endpoint: ENDPOINT, lifecycleUid: instanceId,
      sourceChain: ["root"], state: "active", exp: Math.floor(Date.now() / 1000) + 3600,
      generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
    });

    // A live connection ATTRIBUTED to the freeze-holder principal: a static mint stamps the
    // `principal:` tag, so CONNZ attributes it exactly as it attributes a real serving connection.
    let conn: NatsConnection | undefined;
    if (opts.holderLive) {
      const hid = newIdentity();
      const hcreds = await mintCreds(auth, hid, "agent", { principal: { owner: DEV_OWNER, actor }, lifecycleUid: mintLifecycleUid() });
      conn = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: hcreds, tls: false }), maxReconnectAttempts: 0 });
      holderConns.push(conn);
    }

    // THE CRASH: the shipped barrier freezes, and the op never completes.
    const observed = await gate.observe();
    if (observed === null) throw new Error("the gate vanished right after provisioning");
    const frozen = await endpointRegistrationBarrier(kv, space, {
      endpoint: ENDPOINT, instanceId, opId: mintLifecycleUid(),
    }).freeze(observed.revision);
    if (frozen === null) throw new Error("the shipped barrier did not freeze the gate — residue not built");
    return { instanceId, principal, kv, ...(conn ? { conn } : {}) };
  };

  // Prove the construction produced the defect's state, not something that merely resembles it.
  {
    const { instanceId, kv } = await buildResidue({ holderLive: false });
    const entry = await kv.get(epgateKey(ENDPOINT, instanceId));
    const row = parseEndpointGate(entry!.value, epgateKey(ENDPOINT, instanceId));
    check(
      "RESIDUE: the SHIPPED barrier's own freeze left the gate frozen under a registration op (the crashed-restart state, not a hand-written row)",
      row.state === "frozen" && row.op?.kind === "registration" && typeof row.op?.opId === "string" && row.op.opId.length > 0,
      row,
    );
  }

  // ---------- INVERSE CONTROL: the dead-holder case SUCCEEDS ----------
  // Without this, a mutation that breaks the probe entirely would redden the refusal cells and read
  // as "the guard works". This is the cell that must stay GREEN.
  {
    const { instanceId, principal, kv, conn } = await buildResidue({ holderLive: true });
    await conn!.close(); // the holder DIES — the crashed incarnation is gone
    await wait(300);
    const before = parseEndpointGate((await kv.get(epgateKey(ENDPOINT, instanceId)))!.value, epgateKey(ENDPOINT, instanceId));
    const r = await attempt({
      kv, space, endpoint: ENDPOINT, instanceId,
      recordsKv, probeHolder: realProbe(observerNc), evictHolders: realEvict, log: () => {},
    });
    check("INVERSE CONTROL (dead holder): the reconciliation SUCCEEDS", r.ok === true, r.ok ? undefined : r);
    if (r.ok) {
      check("INVERSE CONTROL: the verdict was an AFFIRMATIVE `gone`, not an inference", r.report.liveness.state === "gone", r.report.liveness);
      check("INVERSE CONTROL: the family row was revoked and the holder verify-evicted",
        r.report.revoked.length === 1 && r.report.evicted.includes(principal), { revoked: r.report.revoked, evicted: r.report.evicted });
    }
    const after = parseEndpointGate((await kv.get(epgateKey(ENDPOINT, instanceId)))!.value, epgateKey(ENDPOINT, instanceId));
    check(
      "INVERSE CONTROL: the gate is OPEN at generation+1 with the coordinate otherwise UNCHANGED (the dead op wrote nothing forward)",
      after.state === "open" && after.op === undefined && after.generation === before.generation + 1 &&
      after.processEpoch === before.processEpoch && after.registrationRevision === before.registrationRevision &&
      after.nameAuthorityRevision === before.nameAuthorityRevision,
      { before, after },
    );
  }

  // ---------- REFUSAL 1 (live holder) ----------
  {
    const { instanceId, principal, kv } = await buildResidue({ holderLive: true }); // connection stays OPEN
    const r = await attempt({
      kv, space, endpoint: ENDPOINT, instanceId,
      recordsKv, probeHolder: realProbe(observerNc), evictHolders: realEvict, log: () => {},
    });
    check("REFUSAL 1 (live holder): refuses with condition `holder-alive`", r.ok === false && r.condition === "holder-alive", r);
    check("REFUSAL 1: the refusal NAMES liveness and the live principal",
      r.ok === false && /ALIVE/.test(r.message) && r.message.includes(principal), r.ok ? undefined : r.message);
    const still = parseEndpointGate((await kv.get(epgateKey(ENDPOINT, instanceId)))!.value, epgateKey(ENDPOINT, instanceId));
    check("REFUSAL 1: the gate is UNTOUCHED — still frozen (a live manager was not evicted)", still.state === "frozen", still);
    const rows = await endpointRegistrationBarrier(kv, space, { endpoint: ENDPOINT, instanceId, opId: mintLifecycleUid() }).enumerate();
    check("REFUSAL 1: the credential family is UNTOUCHED — the row is still active (refuse happened BEFORE any mutation)",
      rows.length === 1 && rows[0]?.state === "active", rows);
  }

  // Runtime adapters can return an invalid enum despite the TypeScript contract.
  {
    const { instanceId, kv } = await buildResidue({ holderLive: false });
    const before = await kv.get(epgateKey(ENDPOINT, instanceId));
    const malformed = await attempt({
      kv, recordsKv, space, endpoint: ENDPOINT, instanceId,
      probeHolder: async () => ({ state: "invalid", detail: "malformed runtime verdict" } as unknown as HolderLiveness),
      evictHolders: realEvict, log: () => {},
    });
    check("MALFORMED HOLDER: only an affirmative gone verdict can pass the guard", !malformed.ok && malformed.condition === "liveness-unestablishable", malformed);
    const after = await kv.get(epgateKey(ENDPOINT, instanceId));
    check("MALFORMED HOLDER: refusal preserves the freeze token", before?.revision === after?.revision);
  }

  // A separate registration executor must pass the same fail-closed guard before repair writes.
  {
    const { instanceId, principal, kv } = await buildResidue({ holderLive: false });
    const executorActor = `executor${mintLifecycleUid()}`;
    const executorPrincipal = principalKey(DEV_OWNER, executorActor).key;
    const executorNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({
      creds: await mintCreds(auth, newIdentity(), "agent", { principal: { owner: DEV_OWNER, actor: executorActor }, lifecycleUid: mintLifecycleUid() }), tls: false,
    }), maxReconnectAttempts: 0 });
    holderConns.push(executorNc);
    const before = await kv.get(epgateKey(ENDPOINT, instanceId));
    const base = { kv, recordsKv, space, endpoint: ENDPOINT, instanceId, probeHolder: realProbe(observerNc), evictHolders: realEvict, log: () => {} };
    const live = await attempt({ ...base, probeRegistrationExecutor: async holder => {
      if (holder !== principal) throw new Error("executor proof received a foreign holder");
      return realProbe(observerNc!)(executorPrincipal);
    } });
    check("EXECUTOR: live separate registration authority refuses with holder-alive", !live.ok && live.condition === "holder-alive" && /registration executor/.test(live.message), live);
    const unknown = await attempt({ ...base, probeRegistrationExecutor: () => realProbe(evictorNc!)(executorPrincipal) });
    check("EXECUTOR: incomplete real sweep refuses with holder-unknown", !unknown.ok && unknown.condition === "holder-unknown", unknown);
    const unavailable = await attempt({ ...base, probeRegistrationExecutor: async () => ({ state: "unestablishable", detail: "executor oracle unavailable" }) });
    check("EXECUTOR: unavailable oracle refuses with liveness-unestablishable", !unavailable.ok && unavailable.condition === "liveness-unestablishable", unavailable);
    for (const verdict of [undefined, { state: "invalid", detail: "invalid enum" }]) {
      const malformed = await attempt({ ...base, probeRegistrationExecutor: async () => verdict as unknown as HolderLiveness });
      check("EXECUTOR: malformed runtime verdict refuses with liveness-unestablishable", !malformed.ok && malformed.condition === "liveness-unestablishable", malformed);
    }
    const after = await kv.get(epgateKey(ENDPOINT, instanceId));
    const family = await endpointRegistrationBarrier(kv, space, { endpoint: ENDPOINT, instanceId, opId: mintLifecycleUid() }).enumerate();
    check("EXECUTOR: all refusals leave the gate revision and active credential family unchanged", before?.revision === after?.revision && family.length === 1 && family[0]?.state === "active");
    await executorNc.close();
    await wait(300);
    const gone = await attempt({ ...base, probeRegistrationExecutor: () => realProbe(observerNc!)(executorPrincipal) });
    check("EXECUTOR: complete sweeps proving both principals gone retain abandoned recovery", gone.ok, gone);
  }

  // ---------- REFUSAL 2 (unknown holder) — THE NAMED MUTATION CELL ----------
  // A REAL under-report: the blind connection holds no CONNZ grant, so the sweep gets zero replies.
  // The holder here is genuinely DEAD (its connection was closed) — so the ONLY thing standing
  // between this cell and a "success" is the refusal to treat an unprovable sweep as death. That is
  // exactly the assume-dead-on-timeout mutation, and it is why this cell is the named target.
  {
    const { instanceId, kv, conn } = await buildResidue({ holderLive: true });
    await conn!.close();
    await wait(300);
    const r = await attempt({
      kv, space, endpoint: ENDPOINT, instanceId,
      recordsKv, probeHolder: realProbe(evictorNc!), // blind: kick-only cred, no CONNZ read grant
      evictHolders: realEvict, log: () => {},
    });
    check("REFUSAL 2 (unknown holder): refuses with condition `holder-unknown`", r.ok === false && r.condition === "holder-unknown", r);
    check("REFUSAL 2: the refusal NAMES unknowability, not death",
      r.ok === false && /UNKNOWN/.test(r.message) && /absence of evidence is not evidence of absence/i.test(r.message),
      r.ok ? undefined : r.message);
    const still = parseEndpointGate((await kv.get(epgateKey(ENDPOINT, instanceId)))!.value, epgateKey(ENDPOINT, instanceId));
    check("REFUSAL 2: the gate stays frozen — an unprovable sweep never authorizes the repair", still.state === "frozen", still);
    // The under-report is REAL, pinned at the primitive: sweepComplete:false, verdict unknown.
    const raw = await observePrincipalLiveness(evictorNc!, auth.account.pub, principalKey(DEV_OWNER, "ghost").key, SWEEP);
    check("REFUSAL 2: the underlying sweep genuinely under-reported (sweepComplete:false ⇒ unknown, never a silent absence)",
      raw.state === "unknown" && raw.sweepComplete === false, raw);
  }

  // ---------- REFUSAL 3 (liveness unestablishable) ----------
  // The rail being down is not something a healthy broker can be asked to produce, so this verdict
  // is injected — but the MAPPING that produces it is the shipped one, exercised below.
  {
    const { instanceId, kv } = await buildResidue({ holderLive: false });
    const r = await attempt({
      kv, space, endpoint: ENDPOINT, instanceId,
      recordsKv, probeHolder: async () => ({ state: "unestablishable", detail: "the delivery daemon is not reachable on the ctl.delivery-admin rail (connect ECONNREFUSED)" }),
      evictHolders: realEvict, log: () => {},
    });
    check("REFUSAL 3 (no oracle): refuses with condition `liveness-unestablishable`", r.ok === false && r.condition === "liveness-unestablishable", r);
    check("REFUSAL 3: the refusal names the missing oracle and disclaims inference from silence",
      r.ok === false && /CANNOT BE ESTABLISHED/.test(r.message) && /will not infer death from silence/i.test(r.message),
      r.ok ? undefined : r.message);
  }

  // ---------- The reply → verdict mapping: every non-verdict is a refusal ----------
  {
    const p = principalKey(DEV_OWNER, "mapcheck").key;
    const other = principalKey(DEV_OWNER, "someoneelse").key;
    check("MAPPING: a reply describing a DIFFERENT principal is unestablishable (echo-bound, never authorizes)",
      holderLivenessFromReply({ principal: other, state: "gone", sweepComplete: true }, p).state === "unestablishable");
    check("MAPPING: a garbled reply is unestablishable",
      holderLivenessFromReply({ nonsense: true }, p).state === "unestablishable");
    check("MAPPING: an absent reply is unestablishable",
      holderLivenessFromReply(undefined, p).state === "unestablishable");
    check("MAPPING: `gone` under an INCOMPLETE sweep is contradictory ⇒ unestablishable, never gone",
      holderLivenessFromReply({ principal: p, state: "gone", sweepComplete: false }, p).state === "unestablishable");
    check("MAPPING: a well-formed, echoing, complete `gone` is the ONLY shape that yields gone",
      holderLivenessFromReply({ principal: p, state: "gone", sweepComplete: true }, p).state === "gone");
    check("MAPPING: `live` passes through as live", holderLivenessFromReply({ principal: p, state: "live", sweepComplete: true }, p).state === "live");
  }

  // ---------- THE LOST-PAGE UNDER-REPORT (adversary seat, Finding 1) ----------
  // A sweep that PAGINATES can lose a later page: page 0 comes back full with `total` promising
  // more, and the next round is silent. The bug this pins is that the loop used to read that
  // silence as the END of the data — `sweepComplete:true` — so a principal living on the page that
  // was never delivered read as absent, and absent-under-a-complete-sweep is exactly what
  // authorizes `gone`. That is "a dropped reply on the gone side": the one thing this command must
  // never do. Scripted, because a healthy broker will not drop a page on demand.
  {
    const VICTIM = principalKey(DEV_OWNER, "pagevictim").key;
    const pageOpts = { settleMs: 50, maxWaitMs: 300, pageLimit: 1 } as const;
    const rounds = (pages: unknown[][]): NatsConnection => {
      let round = 0;
      let cb: ((e: unknown, m: { json: () => unknown }) => void) | undefined;
      return {
        subscribe: (_s: string, o: { callback: (e: unknown, m: { json: () => unknown }) => void }) => { cb = o.callback; return { unsubscribe: () => {} }; },
        publish: () => { const rs = pages[round++] ?? []; setTimeout(() => { for (const r of rs) cb?.(null, { json: () => r }); }, 0); },
      } as unknown as NatsConnection;
    };
    const row = (p: string) => ({ cid: 1000 + Math.floor(Math.random() * 1000), tags: [`principal:${p}`] });
    const pg = (conns: unknown[], total: number) => ({ server: { id: "SERVER_A" }, data: { server_id: "SERVER_A", total, connections: conns } });
    const pgAt = (conns: unknown[], total: number, offset: number) => ({ server: { id: "SERVER_A" }, data: { server_id: "SERVER_A", total, offset, connections: conns } });

    const lost = await observePrincipalLiveness(rounds([[pg([row(principalKey(DEV_OWNER, "filler").key)], 2)], []]), "ACC", VICTIM, pageOpts);
    check("LOST PAGE: page0 full + page1 SILENT is an UNDER-REPORT, not an ending — unknown, sweepComplete:false (never a false `gone`)",
      lost.state === "unknown" && lost.sweepComplete === false, lost);
    const verdict = holderLivenessFromReply(lost, VICTIM);
    check("LOST PAGE: the reconciler's mapping refuses it (a lost page can never authorize the repair)",
      verdict.state !== "gone", verdict);

    // Inverse control: every page delivered, victim on the LAST one — it must read live, so the fix
    // is "notice the loss", not "refuse whenever there is more than one page".
    const seen = await observePrincipalLiveness(rounds([[pg([row(principalKey(DEV_OWNER, "filler").key)], 2)], [pg([row(VICTIM)], 2)]]), "ACC", VICTIM, pageOpts);
    check("LOST PAGE inverse control: with every page delivered, a victim on the LAST page reads LIVE",
      seen.state === "live" && seen.sweepComplete === true, seen);
    // And a genuinely finished multi-page sweep still yields `gone` — the fix must not wedge it.
    const done = await observePrincipalLiveness(rounds([[pg([row(principalKey(DEV_OWNER, "filler").key)], 2)], [pg([row(principalKey(DEV_OWNER, "filler2").key)], 2)]]), "ACC", VICTIM, pageOpts);
    check("LOST PAGE inverse control: a COMPLETE multi-page sweep with the victim nowhere still reads GONE (no permanent wedge)",
      done.state === "gone" && done.sweepComplete === true, done);

    // ANSWERING IS NOT DELIVERING. A narrower sibling of the lost page, found on re-review of the
    // first fix: a server that owes the rest of its data can reply with a WELL-FORMED EMPTY page
    // while its own `total` still says there is more. That is not an ending, but it cleared the
    // debt exactly as silence used to — so the sweep called itself complete on page 0's rows alone.
    // An owed server now discharges its debt only by handing data over, or by showing there is
    // none left (`offset >= total`).
    const emptyMid = await observePrincipalLiveness(rounds([[pgAt([row(principalKey(DEV_OWNER, "filler").key)], 3, 0)], [pgAt([], 3, 1)]]), "ACC", VICTIM, pageOpts);
    check("EMPTY MID-PAGE: an owed server answering with an empty page while offset < total is an UNDER-REPORT (answering is not delivering)",
      emptyMid.state === "unknown" && emptyMid.sweepComplete === false, emptyMid);
    // The inverse control has to reach the `offset >= total` branch as an OWED server, or it is
    // green for the wrong reason. A first draft used total:1, which made page 0 not-full — the loop
    // never paginated, nothing was ever owed, and the cell passed on "single page, complete" while
    // appearing to test the discharge rule. So page 0 is FULL and owing, and page 1 comes back
    // empty with a SHRUNK total (connections closed mid-sweep — real churn): offset has now reached
    // that total, there is genuinely nothing left to hand over, and the debt is discharged.
    const legitEnd = await observePrincipalLiveness(rounds([[pgAt([row(principalKey(DEV_OWNER, "filler").key)], 5, 0)], [pgAt([], 1, 1)]]), "ACC", VICTIM, pageOpts);
    check("EMPTY MID-PAGE inverse control: an OWED server whose offset has reached its (shrunk) total is a legitimate END — still GONE (the rule demands progress, not data that no longer exists)",
      legitEnd.state === "gone" && legitEnd.sweepComplete === true, legitEnd);

    // THE SECOND GUARD SHARED THE SAME HOLE. The design says the probe is a precondition ON TOP OF
    // the barrier's verified eviction — but belt-and-braces is worthless if both are the same belt.
    // `evictDeniedPrincipal` paginates through the same shape, so a lost page made `verifiedGone`
    // lie in exactly the way it made the probe lie. Pinned here so the two guards stay independent.
    const evicted = await evictDeniedPrincipal(
      rounds([[pg([row(principalKey(DEV_OWNER, "filler").key)], 2)], []]),
      evictorNc!, "ACC", VICTIM, { ...pageOpts, maxVerifyRounds: 1 },
    );
    check("LOST PAGE (eviction path): a lost page is scanComplete:false / verifiedGone:false — the barrier's own guard does not inherit the probe's blind spot",
      evicted.verifiedGone === false && evicted.scanComplete === false, evicted);
  }

  // ---------- REFUSAL 4/5: states this repair does not own ----------
  {
    // not-frozen: a freshly provisioned, still-OPEN gate.
    const openInstance = mintLifecycleUid();
    const openKv = await execFor(openInstance);
    await provisionEndpointGateOpen(openKv, { endpoint: ENDPOINT, instanceId: openInstance, principal: principalKey(DEV_OWNER, "opengate").key });
    const r1 = await attempt({
      kv: openKv, space, endpoint: ENDPOINT, instanceId: openInstance,
      recordsKv, probeHolder: async () => { throw new Error("the probe must not run on a gate that is not frozen"); },
      evictHolders: realEvict, log: () => {},
    });
    check("REFUSAL 4 (not frozen): refuses with condition `not-frozen`, BEFORE probing", r1.ok === false && r1.condition === "not-frozen", r1);

    // no-gate: a coordinate that was never provisioned.
    const missing = mintLifecycleUid();
    const r2 = await attempt({
      kv: await execFor(missing), space, endpoint: ENDPOINT, instanceId: missing,
      recordsKv, probeHolder: async () => { throw new Error("the probe must not run when there is no gate"); },
      evictHolders: realEvict, log: () => {},
    });
    check("REFUSAL 5 (no gate): refuses with condition `no-gate`", r2.ok === false && r2.condition === "no-gate", r2);
  }

  // ---------- REFUSAL 6 (eviction unverified): the barrier's own fail-closed step still governs ----------
  // The probe passes (the holder really is dead) but the evictor cannot VERIFY. Both guards must
  // pass, so the gate stays frozen — this is the cell that proves the probe did not REPLACE the
  // barrier's eviction.
  {
    const { instanceId, kv, conn } = await buildResidue({ holderLive: true });
    await conn!.close();
    await wait(300);
    const r = await attempt({
      kv, space, endpoint: ENDPOINT, instanceId,
      recordsKv, probeHolder: realProbe(observerNc), evictHolders: async (hs) => hs.map(() => false), log: () => {},
    });
    check("REFUSAL 6 (eviction unverified): refuses with condition `eviction-unverified` even though the probe said gone",
      r.ok === false && r.condition === "eviction-unverified", r);
    const still = parseEndpointGate((await kv.get(epgateKey(ENDPOINT, instanceId)))!.value, epgateKey(ENDPOINT, instanceId));
    check("REFUSAL 6: the gate stays frozen (the probe is a precondition ON TOP OF the barrier, not a replacement)", still.state === "frozen", still);
  }

  // ---------- KEYED REPAIR: more than one key batch, per-key progress, and the broker step on every attempt ----------
  // One holder carries 300 superseded keys (more than one 256-key eviction batch). Three of them hold live
  // connections, and one more connection under the same principal is on a key that is NOT superseded. The
  // real evictor runs by key. The first attempt's step refuses after the cursor is bound; the second is a
  // resumed attempt and must still run the step for the whole key set before any eviction.
  {
    const instanceId = mintLifecycleUid();
    const actor = `h${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const principal = principalKey(DEV_OWNER, actor).key;
    const kv = await execFor(instanceId);
    await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal });
    const gate = serveIssuanceGateKv(kv, space, { endpoint: ENDPOINT, instanceId });
    const ids = Array.from({ length: 300 }, () => newIdentity());
    const now = Math.floor(Date.now() / 1000);
    for (const id of ids)
      await gate.stage({
        credentialId: mintLifecycleUid(), credentialKey: id.id, iat: now, holderPrincipal: principal, endpoint: ENDPOINT, lifecycleUid: instanceId,
        sourceChain: ["root"], state: "active", exp: now + 3600, generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
      });
    const liveOn = async (id: ReturnType<typeof newIdentity>) => {
      const creds = await mintCreds(auth, id, "agent", { principal: { owner: DEV_OWNER, actor }, lifecycleUid: mintLifecycleUid() });
      const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
      holderConns.push(nc);
      return nc;
    };
    const superseded = [await liveOn(ids[0]!), await liveOn(ids[150]!), await liveOn(ids[299]!)];
    const successor = await liveOn(newIdentity());
    const observed = (await gate.observe())!;
    await endpointRegistrationBarrier(kv, space, { endpoint: ENDPOINT, instanceId, opId: mintLifecycleUid() }).freeze(observed.revision);
    const evictNotes: unknown[] = [];
    const keyedEvict = async (principals: readonly string[], userKeys?: readonly string[]): Promise<boolean[]> => {
      const res = await evictDeniedPrincipals(observerNc!, evictorNc!, auth.account.pub, principals, { ...SWEEP, ...(userKeys ? { userKeys } : {}) });
      evictNotes.push(res.map((r) => ({ kicked: r.kicked, note: r.note })));
      return res.map((r) => r.verifiedGone);
    };
    const batches: number[] = [];
    const stepCalls: number[] = [];
    let claimJwt = auth.account.jwt;
    let refuseStep = true;
    // The freeze-holder must read gone for the repair to start; its key-less successor stays connected, so the
    // probe is answered for the principal's superseded keys alone: the cell is about what the repair does next.
    const base = {
      kv, recordsKv, space, endpoint: ENDPOINT, instanceId, probeHolder: async () => ({ state: "gone" as const, detail: "cell" }), log: () => {},
      evictHolders: async (h: readonly string[], k?: readonly string[]) => { batches.push(k?.length ?? -1); return keyedEvict(h, k); },
      // A real broker revocation: the account claim re-signed with the keys, pushed with a one-shot $SYS user.
      revokeAtBroker: async (keys: readonly { key: string; at: number }[]) => {
        stepCalls.push(keys.length);
        if (refuseStep) throw new Error("cell: the step refused");
        claimJwt = await addAccountRevocations(auth.operator.seed, claimJwt, keys);
        const pusher = newIdentity();
        const pnc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(await mintClaimsUpdaterCreds({ pub: auth.sys.pub, signingSeed: auth.sys.signingSeed! }, auth.account.pub, pusher))), inboxPrefix: `_INBOX_${pusher.id}`, maxReconnectAttempts: 0 });
        try { await pushAccountClaim(pnc, { accountJwt: claimJwt, expectedServerIds: [pnc.info!.server_id], maxWaitMs: 5_000 }); } finally { await pnc.close(); }
      },
    };
    const first = await attempt(base);
    const cursorAfterFirst = await loadEndpointRepairCursor(kv, ENDPOINT, instanceId);
    check("KEYED REPAIR: a refusing broker step refuses `broker-revocation-refused`, evicts nothing, and leaves the cursor bound to the 300 keys",
      first.ok === false && first.condition === "broker-revocation-refused" && batches.length === 0 && superseded.every((c) => !c.isClosed())
        && cursorAfterFirst?.cursor.userKeys?.length === 300 && (cursorAfterFirst.cursor.revokedKeys ?? []).length === 0, { first, batches, stepCalls });
    refuseStep = false;
    const second = await attempt(base);
    // The broker step closes the superseded connections before any eviction runs; the client sees its close a
    // little later, so wait for it rather than read it once.
    for (let t = 0; t < 5_000 && !superseded.every((c) => c.isClosed()); t += 100) await wait(100);
    const cursorAfterSecond = await loadEndpointRepairCursor(kv, ENDPOINT, instanceId);
    check("KEYED REPAIR: the resumed attempt runs the broker step again for all 300 keys before evicting",
      stepCalls.length === 2 && stepCalls[1] === 300, stepCalls);
    check("KEYED REPAIR: eviction runs in key batches of at most 256 (256 then 44), closes every superseded connection and leaves the successor's key connected",
      second.ok === true && JSON.stringify(batches) === JSON.stringify([256, 44]) && superseded.every((c) => c.isClosed()) && !successor.isClosed(),
      { second: second.ok ? "ok" : second, batches, closed: superseded.map((c) => c.isClosed()), successorClosed: successor.isClosed(), cursor: cursorAfterSecond?.cursor.verifiedKeys?.length, evictNotes: JSON.stringify(evictNotes) });
    const fresh = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: await mintCreds(auth, ids[42]!, "agent", { principal: { owner: DEV_OWNER, actor }, lifecycleUid: mintLifecycleUid() }), tls: false }), maxReconnectAttempts: 0 })
      .then(async (c) => { await c.close(); return "accepted"; }, (e: Error) => e.message);
    check("KEYED REPAIR: a superseded key with no live connection is refused at connect after the repair", /Authorization Violation|revoked/i.test(fresh), fresh);
    await successor.close();
  }

  // ---------- MANAGER COMPOSITION through the reconciler (design cells 2t, 2n, 2e, 2i, 2k) ----------
  // The Manager's composer on a root with this space's trust, a retained system seed and the observer credential, as
  // `cotal up` leaves one. Each cell builds a frozen Manager family with real live connections and repairs it.
  {
    const root = mkdtempSync(join(tmpdir(), "gr-mgr-"));
    try {
      saveSpaceAuth(authDir(root), auth);
      const store = workspaceSecretStore(root);
      await retainSystemSigningSeed(store, auth);
      await store.put(membershipObserverCredsKey(space, { injected: false, root }), observerCreds);
      const lines: string[] = [];
      const keyedEvict = async (principals: readonly string[], userKeys?: readonly string[]): Promise<boolean[]> =>
        (await evictDeniedPrincipals(observerNc!, evictorNc!, auth.account.pub, principals, { ...SWEEP, ...(userKeys ? { userKeys } : {}) })).map((r) => r.verifiedGone);
      // A key the broker revokes refuses the reconnect, so its connection stays closed. A key it does not revoke
      // is only kicked, and its client would reconnect (the residual SPEC 13.1 states); `kickOnly` connections do
      // not reconnect, so their close is the evidence that the eviction kicked them.
      const evictCalls: { holders: string[]; userKeys?: string[] }[] = [];
      const recordingEvict = async (principals: readonly string[], userKeys?: readonly string[]): Promise<boolean[]> => {
        evictCalls.push({ holders: [...principals], ...(userKeys ? { userKeys: [...userKeys] } : {}) });
        return keyedEvict(principals, userKeys);
      };
      const liveAs = async (id: ReturnType<typeof newIdentity>, actor: string, kickOnly = false) => {
        const creds = await mintCreds(auth, id, "agent", { principal: { owner: DEV_OWNER, actor }, lifecycleUid: mintLifecycleUid() });
        const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), ...(kickOnly ? { reconnect: false, maxReconnectAttempts: 0 } : { maxReconnectAttempts: -1, reconnectTimeWait: 200 }) });
        holderConns.push(nc);
        return { nc, creds };
      };
      const frozenFamily = async (instanceId: string, holder: string, rows: Parameters<ReturnType<typeof serveIssuanceGateKv>["stage"]>[0][]) => {
        const kv = await execFor(instanceId);
        await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: holder });
        const gate = serveIssuanceGateKv(kv, space, { endpoint: ENDPOINT, instanceId });
        for (const row of rows) await gate.stage(row);
        await endpointRegistrationBarrier(kv, space, { endpoint: ENDPOINT, instanceId, opId: mintLifecycleUid() }).freeze((await gate.observe())!.revision);
        return kv;
      };
      const now = Math.floor(Date.now() / 1000);
      const row = (instanceId: string, holder: string, extra: Record<string, unknown>) => ({
        credentialId: mintLifecycleUid(), credentialKey: "", holderPrincipal: holder, endpoint: ENDPOINT, lifecycleUid: instanceId,
        sourceChain: ["root"], state: "active" as const, exp: now + 3600, generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0, ...extra,
      });
      const repair = async (kv: KV, instanceId: string) => attempt({
        kv, recordsKv, space, endpoint: ENDPOINT, instanceId, probeHolder: async () => ({ state: "gone" as const, detail: "cell" }),
        evictHolders: recordingEvict,
        ...(await brokerRevocationForManager({ space, servers: SERVERS, root, instanceId, log: (l) => lines.push(l) }, store)),
        log: () => {},
      });

      // 2t / 2g: this root's own instance. Its serve principal has a keyed row and an unkeyed legacy row, and a live
      // connection on an unknown key under that principal. The keyed sweep alone cannot see it; the unfiltered sweep must.
      {
        const serve = newIdentity();
        const own = createManagerInstanceIdentity(root, space, () => ({ instanceId: mintLifecycleUid(), serveIdentity: serve }));
        const principal = principalKey(DEV_OWNER, serve.id).key;
        const keyed = await liveAs(serve, serve.id);
        const unknownKey = await liveAs(newIdentity(), serve.id, true);
        const kv = await frozenFamily(own.instanceId, principal, [
          row(own.instanceId, principal, { credentialKey: serve.id, iat: credsClaims(keyed.creds).iat }),
          row(own.instanceId, principal, {}),
        ]);
        const r = await repair(kv, own.instanceId);
        for (let t = 0; t < 5_000 && !(keyed.nc.isClosed() && unknownKey.nc.isClosed()); t += 100) await wait(100);
        const cursor = await loadEndpointRepairCursor(kv, ENDPOINT, own.instanceId);
        const sweeps = evictCalls.filter((c) => c.holders.includes(principal));
        check("2t/2g: the keyed connection and the unknown-key connection of one holder are both evicted before the holder is recorded, and the gate reopens",
          r.ok && keyed.nc.isClosed() && unknownKey.nc.isClosed() && sweeps.some((c) => c.userKeys?.includes(serve.id)) && sweeps.some((c) => c.userKeys === undefined),
          { r: r.ok ? "ok" : r, keyed: keyed.nc.isClosed(), unknown: unknownKey.nc.isClosed(), sweeps });
        check("2t: the serve key is revoked at the broker and the Manager cursor carried no key field",
          accountRevocations((await getSpaceAuth(store, space))!.account.jwt)[serve.id] !== undefined && (cursor === null || cursor.cursor.userKeys === undefined), cursor);
      }

      // 2n: a single-use keeper key the store records as spent, still connected: no entry is published, and the
      // connection is evicted by key before the reopen. (The record's expiry stands in for a JWT past exp + 600.)
      {
        const iid = loadManagerInstanceIdentity(root, space)!.instanceId;
        const keeper = newIdentity();
        const live = await liveAs(keeper, keeper.id, true);
        await recordSingleUseKey(store, space, keeper.id, now - REVOCATION_PRUNE_MARGIN_SEC - 60);
        const kv = await execFor(iid);
        const gate = serveIssuanceGateKv(kv, space, { endpoint: ENDPOINT, instanceId: iid });
        await gate.stage(row(iid, principalKey(DEV_OWNER, keeper.id).key, { credentialKey: keeper.id, iat: credsClaims(live.creds).iat }));
        await endpointRegistrationBarrier(kv, space, { endpoint: ENDPOINT, instanceId: iid, opId: mintLifecycleUid() }).freeze((await gate.observe())!.revision);
        const r = await repair(kv, iid);
        for (let t = 0; t < 5_000 && !live.nc.isClosed(); t += 100) await wait(100);
        check("2n: a spent single-use key gets no claim entry, and its still-open connection is evicted by key before the reopen",
          r.ok && live.nc.isClosed() && evictCalls.some((c) => c.userKeys?.includes(keeper.id)) && accountRevocations((await getSpaceAuth(store, space))!.account.jwt)[keeper.id] === undefined,
          { r: r.ok ? "ok" : r, closed: live.nc.isClosed(), evictCalls });
      }

      // 2i / 2e(b) / 2k: an instance this root does not hold. Its keyed standing rows and its per-session row (with no
      // single-use record here) are evicted by holder, put no key in the claim, and the residual is logged once.
      {
        const fServe = newIdentity(), fGw = newIdentity(), fSess = newIdentity();
        const fIid = mintLifecycleUid();
        const lServe = await liveAs(fServe, fServe.id, true), lGw = await liveAs(fGw, fGw.id, true), lSess = await liveAs(fSess, fSess.id, true);
        const kv = await frozenFamily(fIid, principalKey(DEV_OWNER, fServe.id).key, [
          row(fIid, principalKey(DEV_OWNER, fServe.id).key, { credentialKey: fServe.id, iat: now - 5 }),
          row(fIid, principalKey(DEV_OWNER, fGw.id).key, { credentialKey: fGw.id, iat: now - 5 }),
          row(fIid, principalKey(DEV_OWNER, fSess.id).key, { credentialKey: fSess.id, iat: now - 5 }),
          row(fIid, principalKey(DEV_OWNER, newIdentity().id).key, {}),
        ]);
        lines.length = 0;
        const r = await repair(kv, fIid);
        for (let t = 0; t < 5_000 && ![lServe, lGw, lSess].every((c) => c.nc.isClosed()); t += 100) await wait(100);
        const claim = accountRevocations((await getSpaceAuth(store, space))!.account.jwt);
        const swept = new Set(evictCalls.filter((c) => c.userKeys === undefined).flatMap((c) => c.holders));
        check("2i/2e(b): another instance's reusable and unproven keys are evicted by holder and none enters the claim",
          r.ok && [lServe, lGw, lSess].every((c) => c.nc.isClosed()) && [fServe, fGw, fSess].every((k) => swept.has(principalKey(DEV_OWNER, k.id).key) && claim[k.id] === undefined),
          { r: r.ok ? "ok" : r, closed: [lServe, lGw, lSess].map((c) => c.nc.isClosed()), claim: [fServe, fGw, fSess].map((k) => claim[k.id]), evictCalls });
        check("2k: the residual for an instance whose keys are not recorded is logged once, naming the supervisor and executor, with no tracker id",
          lines.filter((l) => /keys are not recorded/.test(l)).length === 1 && lines.some((l) => /supervisor and executor/.test(l)) && !lines.some((l) => /[A-Z]{3,}-\d+/.test(l)), lines);
        check("2i: another instance's credentials still connect afresh, so its owner's next start is not refused",
          (await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: lServe.creds, tls: false }), maxReconnectAttempts: 0 }).then(async (c) => { await c.close(); return true; }, () => false)));
      }

      // 2e(a): another instance that minted on this root: its recorded single-use key IS revoked at the broker.
      {
        const sess = newIdentity(), fIid = mintLifecycleUid();
        await recordSingleUseKey(store, space, sess.id, now + 300);
        const live = await liveAs(sess, sess.id);
        const kv = await frozenFamily(fIid, principalKey(DEV_OWNER, sess.id).key, [row(fIid, principalKey(DEV_OWNER, sess.id).key, { credentialKey: sess.id, iat: now - 5, exp: now + 300 })]);
        const r = await repair(kv, fIid);
        for (let t = 0; t < 5_000 && !live.nc.isClosed(); t += 100) await wait(100);
        check("2e(a): a single-use key this root's store records is revoked at the broker for another instance, at its expiry",
          r.ok && (accountRevocations((await getSpaceAuth(store, space))!.account.jwt)[sess.id] ?? 0) >= now + 300 && live.nc.isClosed(), { r: r.ok ? "ok" : r });
      }

      // The publication guard on a plan with no key to publish (SPEC 13.1): an unanswered note naming this broker run
      // refuses a foreign evict-only repair before any write; the same note answered by the applied record lets it run.
      {
        const notePath = join(authDir(root), `${spaceSegment(space)}.claims-unconfirmed.json`);
        const runId = observerNc!.info!.server_id;
        const pushKey = newIdentity().id;
        writeFileSync(notePath, JSON.stringify({ v: 1, serverId: runId, servers: SERVERS, pushKey, at: new Date().toISOString() }));
        const holder = newIdentity(), fIid = mintLifecycleUid();
        const kv = await frozenFamily(fIid, principalKey(DEV_OWNER, holder.id).key, [row(fIid, principalKey(DEV_OWNER, holder.id).key, {})]);
        const calls = evictCalls.length;
        const rowsBefore = (await endpointRegistrationBarrier(kv, space, { endpoint: ENDPOINT, instanceId: fIid, opId: mintLifecycleUid() }).enumerate()).map((r) => r.state);
        const claimBefore = (await getSpaceAuth(store, space))!.account.jwt;
        const recordBefore = await readAppliedClaim(store, space);
        const refused = await repair(kv, fIid);
        const rowsAfter = (await endpointRegistrationBarrier(kv, space, { endpoint: ENDPOINT, instanceId: fIid, opId: mintLifecycleUid() }).enumerate()).map((r) => r.state);
        const notPublished = (await getSpaceAuth(store, space))!.account.jwt === claimBefore && (await readAppliedClaim(store, space))?.pushKey === recordBefore?.pushKey;
        check("publication guard: an unanswered note on this run refuses a foreign evict-only repair, naming it, before any ledger write or eviction, and nothing is re-signed or pushed",
          !refused.ok && refused.condition === "broker-revocation-refused" && /never answered/.test(refused.message) && evictCalls.length === calls && notPublished
            && JSON.stringify(rowsAfter) === JSON.stringify(rowsBefore) && (await loadEndpointRepairCursor(kv, ENDPOINT, fIid)) === null, { refused, rowsBefore, rowsAfter, notPublished });
        await writeAppliedClaim(store, space, { accountJwt: (await getSpaceAuth(store, space))!.account.jwt, serverId: runId, pushKey });
        const answered = await repair(kv, fIid);
        check("publication guard: the same note, answered by the applied record, is cleared and the repair completes",
          answered.ok && (!existsSync(notePath) || JSON.parse(readFileSync(notePath, "utf8")) === null), answered);
      }

      // A composer refusal in `cotal manager reconcile` comes after the gate guards and names its cause: a stripped
      // signer repairing another instance refuses broker-revocation-refused on a frozen gate, and a missing gate is
      // still reported as no-gate first.
      {
        const signerRoot = mkdtempSync(join(tmpdir(), "gr-signer-"));
        try {
          mkdirSync(authDir(signerRoot), { recursive: true });
          writeFileSync(join(authDir(signerRoot), "auth.json"), JSON.stringify(stripSpaceAuth(auth)));
          const signerStore = workspaceSecretStore(signerRoot);
          const step = async (instanceId: string) => managerRepairStep({ space, workspaceRoot: signerRoot, secrets: signerStore }, auth, instanceId, SERVERS);
          const holder = newIdentity(), fIid = mintLifecycleUid();
          const kv = await frozenFamily(fIid, principalKey(DEV_OWNER, holder.id).key, [row(fIid, principalKey(DEV_OWNER, holder.id).key, {})]);
          const calls = evictCalls.length;
          const refused = await attempt({ kv, recordsKv, space, endpoint: ENDPOINT, instanceId: fIid, probeHolder: async () => ({ state: "gone" as const, detail: "cell" }),
            evictHolders: recordingEvict, ...(await step(fIid)), log: () => {} });
          check("reconcile, stripped signer: another instance's frozen gate refuses broker-revocation-refused with the cause, and nothing is evicted",
            !refused.ok && refused.condition === "broker-revocation-refused" && /stripped signer/.test(refused.message) && evictCalls.length === calls
              && parseEndpointGate((await kv.get(epgateKey(ENDPOINT, fIid)))!.value, epgateKey(ENDPOINT, fIid)).state === "frozen", refused);
          const missing = mintLifecycleUid();
          const noGate = await attempt({ kv: await execFor(missing), recordsKv, space, endpoint: ENDPOINT, instanceId: missing, probeHolder: async () => ({ state: "gone" as const, detail: "cell" }),
            evictHolders: recordingEvict, ...(await step(missing)), log: () => {} });
          check("reconcile, stripped signer: a target with no gate is still reported no-gate, before the broker step",
            !noGate.ok && noGate.condition === "no-gate", noGate);
        } finally {
          rmSync(signerRoot, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // ---------- The probe is READ-ONLY: observing a live holder never disturbs it ----------
  {
    const { principal, conn } = await buildResidue({ holderLive: true });
    const v = await realProbe(observerNc)(principal);
    await wait(300);
    check("READ-ONLY: probing a LIVE holder reports live and leaves the connection connected (no KICK on the read path)",
      v.state === "live" && !conn!.isClosed(), { verdict: v, closed: conn!.isClosed() });
    await conn!.close();
  }

  console.log(`\nGATE-RECONCILE SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
  if (fail) process.exitCode = 1;
} catch (e) {
  fail++;
  console.error("  ✗ scenario threw:", e);
  process.exitCode = 1;
} finally {
  for (const nc of [...holderConns, ...execConns, observerNc, evictorNc]) { try { await nc?.close(); } catch { /* */ } }
  srv.kill("SIGKILL"); // exact PID — never pkill nats-server
  await awaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}
process.exit(process.exitCode ?? 0);
