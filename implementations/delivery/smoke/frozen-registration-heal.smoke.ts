/**
 * A daemon endpoint whose registration froze its own gate heals while the daemon lives (SPEC 13.1), live,
 * against a real nats-server rendered from a root on disk, the real delivery daemon and real minted
 * credentials. S6 is a registration and a renewal run together, with the registration's data-credential put
 * and the daemon's data-credential read held, released 500 ms apart: the registration's eviction times out
 * on the daemon's serial rail and leaves the gate frozen after its broker step revoked the daemon's key.
 *
 * Cells (numbered as in the design):
 *  - 1: after the bound one renewal heals: gate open, a fresh unrevoked key bound and serving, fetch OK;
 *  - 3: a renewal before the bound refuses naming the earliest time; gate frozen; nothing minted;
 *  - 3b: with the original's executor connected past a short bound, the renewal names it live;
 *  - 3d / 7b: a bootstrap after a freeze waits for eligibility, then registers; it never refuses;
 *  - 2b2: with the rail still held, the heal reopens the gate, its adoption times out with the step named,
 *    and the retry a minute later adopts; the same with one store-credential put failing;
 *  - 4t / 5: the plan carries the daemon's adopted key, which the repair's claim carries and its row reads
 *    revoked; the healing renewal's own key is not revoked;
 *  - 4u: a connection on the executor's key under another principal, and one with no principal tag, refuse;
 *  - 4p: a second holder connection on a key outside the revoked set refuses naming it;
 *  - 4s: a holder connection on a planned key whose revocation is spent refuses naming it;
 *  - 4r: the executor credential dialed twice reads live until both close; after exp a third dial is refused;
 *  - 4b / 4g: no commit: the repair fences the spec (or an absent spec with a tagged delete marker) and
 *    abort-reopens at the fenced revision with the value unchanged; a renewal then serves;
 *  - 4c / 4l: the op's own signed spec write completes; an advanced spec with no header or another op's
 *    header refuses and the gate stays frozen;
 *  - 4e: a crash after the fence, then a second repair, the resuming registration and the original's
 *    read-back each find the fence and none completes;
 *  - 4f: an advanced spec with another value refuses;
 *  - 4x / 4y: a fence that loses its pin restarts from a fresh read while the repair's claim stands, and
 *    stops at once, writing nothing more, under another repair's claim;
 *  - 4i / 4j: a repair claim makes the original's reopen lose; a stalled repair is re-claimed only after its
 *    executor is proven finished;
 *  - 4q: a cursor that recorded keys still refuses a no-step attempt across a claim and a re-claim;
 *  - 4o: a registration whose executor has ended publishes nothing;
 *  - 4w: a ready write failing after a good adoption names the stale status, not the adoption;
 *  - 9: a legacy freeze refuses the renewal naming `cotal down` then `cotal up`;
 *  - 10: eligibility is the broker's clock, so nothing is written before the bound.
 * Cells 2, 6, 7, 7a and 8 (the binder) are in frozen-registration-binder.smoke.ts; cell 0 is
 * attributed-freeze.smoke.ts; cells 4m and 7c are the existing artifacts-endpoint and gate-reconcile suites.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connect, credsAuthenticator, headers } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import {
  ARTIFACTS_ENDPOINT, DEV_OWNER, KEYED_CURSOR_WITHOUT_STEP, RECORD_KINDS, REGISTRATION_OP_HEADER, REPAIR_FENCE_HEADER, accountRevocations, claimFrozenRegistration,
  credsClaims, endpointRegistrationBarrier, epAuthBucket, idFromCreds, mintCreds, mintLifecycleUid, newIdentity, observeAccountLivenessWithCreds, opMark,
  completeFrozenRegistrationFromSpec, principalKey, provisionEndpointGateOpen, reconcileAttributedFreeze, reconcileEndpointGate, recordSpecKey, recordStatusKey, epgateKey, recordsBucket, saveEndpointRepairCursor, specIntentDigest, type SpecStream,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_INSTANCE_KIND, DAEMON_ENDPOINT_SERVE_CREDS_KIND, HealNotYetEligible, PostReopenFailure, ReadyWriteFailed, bootstrapDaemonEndpoint, brokerRevocationForDaemonEndpoint, daemonEndpointKey,
  authDir, makeManagerEndpointHolderEvictor, readDaemonEndpointServeId, recordSingleUseKey, renewDaemonEndpoint, REVOCATION_PRUNE_MARGIN_SEC, singleUseKeyKey, spaceSegment, spentUserKeys,
} from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { freezeByS6, holdNextAdoption, refusal, spec, stack, wait, type Stack } from "./_frozen-registration.js";

const EXPECTED_CELLS = 38;
// The executor lifetime: longer than a registration's own work plus the 5 s margin inside which an
// executor publishes nothing, so a registration that is not held completes its broker step.
const TTL = 30;
const { check, finish, passed, failed } = createSuite();

const servedKey = async (s: Stack): Promise<string> => credsClaims((await s.store.get(daemonEndpointKey(s.space, ARTIFACTS_ENDPOINT, DAEMON_ENDPOINT_SERVE_CREDS_KIND)))!).sub!;
const revokedAt = async (s: Stack, key: string): Promise<number | undefined> => accountRevocations((await s.savedAuth()).account.jwt)[key];
const untilEligible = async (s: Stack) => {
  const g = await s.gate();
  const exp = g?.row.op?.executor?.exp;
  if (exp !== undefined) await wait(Math.max(0, (exp + 61) * 1000 - Date.now()) + 1_000);
};

/** Cells 3, 1, 4t and 5 on one S6 freeze. */
async function healAfterBound(s: Stack): Promise<void> {
  const before = await servedKey(s);
  const s6 = await freezeByS6(s);
  const frozen = await s.gate();
  check("S6 leaves the gate frozen under an attributed registration on a root on disk",
    frozen?.row.state === "frozen" && frozen.row.op?.executor?.principal.startsWith("local.epexec_") === true && frozen.row.op.intent !== undefined, { s6, frozen });

  // S6's concurrent renewal can store a credential of its own, so "nothing minted" is measured from here.
  const afterS6 = await servedKey(s);
  const early = await refusal(renewDaemonEndpoint(s.target("early"), spec()));
  const stillFrozen = await s.gate();
  check("3: a renewal right after the freeze refuses naming the earliest time; gate frozen; nothing minted",
    /not yet eligible until/.test(early) && stillFrozen?.revision === frozen?.revision && (await servedKey(s)) === afterS6, { early, stillFrozen: stillFrozen?.revision, frozen: frozen?.revision });

  await untilEligible(s);
  const t0 = Date.now();
  const healed = await refusal(renewDaemonEndpoint(s.target("heal"), spec()));
  const g = await s.gate();
  const after = await servedKey(s);
  const state = await s.serveState();
  check("1: after the bound one renewal reopens the gate, binds a fresh key, reports it serving, and fetch succeeds",
    healed === "ok" && g?.row.state === "open" && after !== before && typeof state === "object" && state.bound === true && state.connection === "serving"
      && (await s.fetch()) === "ok", { healed, g, state, ms: Date.now() - t0 });
  check("4t: the daemon's adopted key before the freeze is in the account claim after the repair",
    (await revokedAt(s, before)) !== undefined, before);
  check("5: the healing renewal's own key is not revoked", (await revokedAt(s, after)) === undefined, after);
}

/** Cell 3b: the original's executor connected past a short bound is named live. */
async function liveExecutor(s: Stack): Promise<void> {
  await freezeByS6(s);
  const frozen = (await s.gate())!;
  const exec = frozen.row.op!.executor!;
  // The executor's own credential is gone with its process; a second signer-minted connection under the same
  // principal stands for one that is still connected (4v: a signer holder can always do this).
  const actor = exec.principal.split(".")[1]!;
  const twin = await mintCreds(s.auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: ARTIFACTS_ENDPOINT, instanceId: await s.instanceId() }, principal: { owner: DEV_OWNER, actor }, expiresInSeconds: 600 });
  const nc = await connect({ servers: s.servers, authenticator: credsAuthenticator(new TextEncoder().encode(twin)), inboxPrefix: `_INBOX_${idFromCreds(twin)}` });
  await untilEligible(s);
  const live = await refusal(renewDaemonEndpoint(s.target("live"), spec()));
  check("3b / 4v: with a connection under the executor's principal past the bound, the renewal refuses naming it; nothing reopens",
    /still connected/.test(live) && live.includes(exec.principal) && (await s.gate())?.row.state === "frozen", live);
  await nc.close();
  const healed = await refusal(renewDaemonEndpoint(s.target("after"), spec()));
  check("3b: once it closes, the renewal proceeds", healed === "ok" && (await s.gate())?.row.state === "open", healed);
}

/** Cells 4u, 4p and 4s: the key binding and the holder check. */
async function keyBindings(s: Stack): Promise<void> {
  const adoptedBefore = await servedKey(s);
  await freezeByS6(s);
  const exec = (await s.gate())!.row.op!.executor!;
  await untilEligible(s);
  // A connection on the executor's key needs that key's seed, which only the registration held; the
  // guard's own check is driven here through a sweep that reports one, as a connection on it would show.
  const sweepWith = (row: { principal?: string; userNkey?: string }) => async () => {
    const real = await observeAccountLivenessWithCreds({ servers: s.servers, observerCreds: await s.observerCreds(), accountId: s.auth.account.pub });
    return { ...real, conns: [...real.conns, { serverId: real.provenServerId!, cid: 999_999, ...row }] };
  };
  const kv = await s.authKv();
  const recordsKv = await s.recordsKv();
  const repairUnder = async (row: { principal?: string; userNkey?: string }, spentKeys: (keys: readonly string[], now: number) => Promise<Set<string>> = async () => new Set()) => refusal(reconcileEndpointGate({
    kv, recordsKv, space: s.space, endpoint: ARTIFACTS_ENDPOINT, instanceId: await s.instanceId(),
    probeHolder: async () => ({ state: "unestablishable", detail: "attributed" }), evictHolders: async (h) => h.map(() => false),
    revokeAtBroker: async () => {}, log: () => {},
    attributedRepair: { executor: { principal: principalKey(DEV_OWNER, "eprep_x").key, key: newIdentity().id, exp: 1 }, repairId: mintLifecycleUid(),
      sweep: sweepWith(row), spentKeys, stream: await s.recordsStream() },
  }));
  const other = await repairUnder({ principal: "local.someoneelse", userNkey: exec.key });
  const none = await repairUnder({ userNkey: exec.key });
  check("4u: a connection on the executor's key under another principal refuses before any write", /authenticates with the frozen registration's executor's key/.test(other), other);
  check("4u: the same with no principal tag (unattributable) refuses", /authenticates with/.test(none) && (await s.gate())?.row.state === "frozen", none);
  const servePrincipal = principalKey(DEV_OWNER, (await readDaemonEndpointServeId(s.store, s.space, ARTIFACTS_ENDPOINT))!).key;
  const stray = newIdentity().id;
  const holder = await repairUnder({ principal: servePrincipal, userNkey: stray });
  check("4p: a holder connection on a key outside the revoked set refuses naming it", /did not revoke/.test(holder) && holder.includes(stray), holder);
  const keyless = await repairUnder({ principal: "local.anything" });
  check("4u: a sweep row with no readable key refuses", /cannot read/.test(keyless), keyless);
  // 4s: a holder connection on a planned key whose single-use record is spent by the broker's clock, so the
  // push would not carry it: the repair refuses naming it. The daemon's key adopted before the freeze is in
  // the plan (cell 4t); S6 revoked it, so its connection is reported through the sweep as above. The record
  // is removed after.
  await recordSingleUseKey(s.store, s.space, adoptedBefore, Math.floor(Date.now() / 1000) - 3 * REVOCATION_PRUNE_MARGIN_SEC);
  const spent = await repairUnder({ principal: servePrincipal, userNkey: adoptedBefore }, (keys, now) => spentUserKeys(s.store, s.space, keys, now));
  await s.store.delete(singleUseKeyKey(s.space, adoptedBefore));
  check("4s: a holder connection on a planned key whose revocation is spent refuses naming it; gate frozen",
    /whose revocation is spent/.test(spent) && spent.includes(adoptedBefore) && (await s.gate())?.row.state === "frozen", spent);
  const healed = await refusal(renewDaemonEndpoint(s.target("heal"), spec()));
  check("4p: with the daemon's connection only on the revoked key, the repair proceeds and reopens", healed === "ok", healed);
}

/** Cell 2b2: the heal with the rail still held, then a store-credential put failing once. */
async function healWhileRailHeld(s: Stack): Promise<void> {
  // The rail is serial, so the repair's own keyed eviction runs on it ahead of the adoption. The hold is
  // armed once the rail answers a serial request, so it catches the heal's adoption, as in S6.
  await freezeByS6(s);
  await untilEligible(s);
  await s.admin.requestDeliveryAdmin("artifactHolders", { endpoint: ARTIFACTS_ENDPOINT }, 120_000).catch(() => undefined);
  const s6 = { releaseRail: holdNextAdoption(s) };
  const t0 = Date.now();
  let first: unknown;
  try { await renewDaemonEndpoint(s.target("heal"), spec()); } catch (e) { first = e; }
  const message = (first as Error | undefined)?.message ?? "";
  const reopened = (await s.gate())?.row.state === "open";
  const during = await s.serveState();
  check("2b2: the heal reopens the gate, its adoption times out, and the line names the adoption with a minute retry",
    first instanceof PostReopenFailure && reopened && /but the daemon's adoption failed: .*; retrying every minute/.test(message), message);
  // The point is an answer during the held rail that is not bound. Which cause it names depends on what the
  // binder saw last: the revoked credential retrying, its retirement for the revoked row, or a later
  // adoption (S6's renewal) refused while the gate was still frozen. Each is a not-serving state, with a cause.
  const heldCauses = [/retrying since/, /ledger row is revoked/, /the last bind was refused: .*frozen, not open/];
  check("2b2: serveState answers off the held rail, never bound, while the heal's adoption is held",
    typeof during === "object" && during.bound === false && during.connection !== "serving"
      && (during.credential === undefined || during.connection === "retrying" || during.connection === "closed")
      && heldCauses.some((c) => c.test(String(during.cause))), during);
  s6.releaseRail?.();
  await wait(60_000 + 5_000);
  const retried = await refusal(renewDaemonEndpoint(s.target("retry"), spec()));
  check("2b2: released, the next minute's retry remints and adopts, and fetch succeeds; no 6 h wait",
    retried === "ok" && (await s.fetch()) === "ok" && Date.now() - t0 < 6 * 60_000, { retried });

  await freezeByS6(s);
  await untilEligible(s);
  s.failPut.add(`heal2:${"artifact-data.creds"}`);
  let second: unknown;
  try { await renewDaemonEndpoint(s.target("heal2"), spec()); } catch (e) { second = e; }
  check("2b2: a store-credential put failing after the reopen names the store credentials and is retried",
    second instanceof PostReopenFailure && /but the store credentials failed: .*; retrying every minute/.test((second as Error).message), (second as Error | undefined)?.message);
  check("2b2: the next retry succeeds", (await refusal(renewDaemonEndpoint(s.target("heal2r"), spec()))) === "ok");
}

/** Cells 3d and 7b: a bootstrap after a freeze waits for eligibility, then registers. */
async function bootstrapWaits(s: Stack): Promise<void> {
  await freezeByS6(s);
  const t0 = Date.now();
  const lines: string[] = [];
  const up = await refusal(bootstrapDaemonEndpoint({ ...s.target("up"), log: (l) => lines.push(l) }, spec()));
  check("3d: a bootstrap right after the freeze prints the earliest time, waits, then registers; it never refuses",
    up === "ok" && lines.some((l) => /waiting until .* for its executor's bound/.test(l)) && (await s.gate())?.row.state === "open", { up, lines, ms: Date.now() - t0 });
  await freezeByS6(s);
  await s.restartDaemon();
  const restarted = await refusal(bootstrapDaemonEndpoint(s.target("restart"), spec()));
  check("7b: a daemon-only restart after a freeze waits for eligibility, then registers", restarted === "ok" && (await s.fetch()) === "ok", restarted);
}

/** Freeze the gate as an attributed registration would, under an executor this test holds, and return
 *  what the repair and the signed writes need. The executor credential expires `ttl` seconds out. */
async function attributedFreeze(s: Stack, ttl = TTL) {
  const kv = await s.authKv();
  const iid = await s.instanceId();
  const opId = mintLifecycleUid();
  const id = newIdentity();
  const creds = await mintCreds(s.auth, id, "endpoint-serve-executor", { endpointServeExecutor: { endpoint: ARTIFACTS_ENDPOINT, instanceId: iid }, principal: { owner: DEV_OWNER, actor: `epexec_${opId}` }, expiresInSeconds: ttl });
  const executor = { principal: principalKey(DEV_OWNER, `epexec_${opId}`).key, key: id.id, exp: credsClaims(creds).exp! };
  const recordsKv = await s.recordsKv();
  const specKey = recordSpecKey(RECORD_KINDS.svc, [ARTIFACTS_ENDPOINT, iid]);
  const current = await recordsKv.get(specKey);
  const value = current?.operation === "PUT" ? JSON.parse(new TextDecoder().decode(current.value)) as unknown : { endpoint: ARTIFACTS_ENDPOINT, owner: DEV_OWNER, clusterDigests: [], protocol: { v: 1 } };
  const barrier = endpointRegistrationBarrier(kv, s.space, { endpoint: ARTIFACTS_ENDPOINT, instanceId: iid, opId, attribution: { executor, intent: { specDigest: specIntentDigest(value) } } });
  const observed = await barrier.observe();
  const freezeToken = observed?.state === "open" ? await barrier.freeze(observed.revision) : null;
  if (freezeToken === null) throw new Error(`the test freeze needs an open gate, and the gate is ${observed?.state ?? "absent"}`);
  return { kv, recordsKv, iid, opId, executor, creds, specKey, value, freezeToken, barrier };
}

/** The guarded repair as the renewal's heal runs it, in a fresh `eprep_` executor, on this stack. */
async function repair(s: Stack, opts: { revokeAtBroker?: boolean; wrapStream?: (stream: SpecStream) => SpecStream; log?: (line: string) => void } = {}) {
  const iid = await s.instanceId();
  const repairId = mintLifecycleUid();
  const id = newIdentity();
  const creds = await mintCreds(s.auth, id, "endpoint-serve-executor", { endpointServeExecutor: { endpoint: ARTIFACTS_ENDPOINT, instanceId: iid }, principal: { owner: DEV_OWNER, actor: `eprep_${repairId}` }, expiresInSeconds: TTL });
  const nc = await connect({ servers: s.servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${id.id}` });
  try {
    const kv = await new Kvm(nc).open(epAuthBucket(s.space));
    const recordsKv = await new Kvm(nc).open(recordsBucket(s.space));
    const step = opts.revokeAtBroker === false ? {} : await brokerRevocationForDaemonEndpoint({ space: s.space, servers: s.servers, auth: s.auth, log: () => {} }, s.store, ARTIFACTS_ENDPOINT);
    const stream: SpecStream = { jsm: await jetstreamManager(nc), bucket: recordsBucket(s.space) };
    return await refusal(reconcileAttributedFreeze({
      kv, recordsKv, space: s.space, endpoint: ARTIFACTS_ENDPOINT, instanceId: iid,
      probeHolder: async () => ({ state: "unestablishable", detail: "attributed" }),
      evictHolders: makeManagerEndpointHolderEvictor({ space: s.space, servers: s.servers, auth: s.auth, log: () => {} }),
      ...step, log: opts.log ?? (() => {}),
      attributedRepair: {
        executor: { principal: principalKey(DEV_OWNER, `eprep_${repairId}`).key, key: id.id, exp: credsClaims(creds).exp! }, repairId,
        sweep: async () => observeAccountLivenessWithCreds({ servers: s.servers, observerCreds: await s.observerCreds(), accountId: s.auth.account.pub }),
        spentKeys: (keys, now) => spentUserKeys(s.store, s.space, keys, now),
        stream: opts.wrapStream ? opts.wrapStream(stream) : stream,
      },
    }));
  } finally {
    await nc.close().catch(() => {});
  }
}

/** The records stream with `before` run once, just ahead of the repair's first fenced write: a test-only
 *  view of the stream the repair is handed, so a write can land between its decision read and its fence. */
function beforeFirstFence(stream: SpecStream, before: () => Promise<void>): SpecStream {
  let done = false;
  const bind = (o: object, v: unknown) => (typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(o) : v);
  const js = stream.jsm.jetstream();
  const fencing = new Proxy(js, {
    get(t, p, r) {
      if (p !== "publish") return bind(t, Reflect.get(t, p, r));
      return async (...a: Parameters<typeof js.publish>) => {
        if (!done && a[2]?.headers?.get(REPAIR_FENCE_HEADER)) { done = true; await before(); }
        return t.publish(...a);
      };
    },
  });
  const jsm = new Proxy(stream.jsm, { get: (t, p, r) => (p === "jetstream" ? () => fencing : bind(t, Reflect.get(t, p, r))) });
  return { ...stream, jsm };
}

/** Cells 4b, 4g, 4c, 4l, 4f, 4e, 4x and 4y: the fence and the outcome. */
async function fenceOutcomes(s: Stack): Promise<void> {
  // A fresh stream handle per read: the harness re-dials its executor connection when the instance id moves.
  const leaderHeader = async (key: string, name: string) => {
    const stream = await s.recordsStream();
    const m = await stream.jsm.streams.getMessage(`KV_${stream.bucket}`, { last_by_subj: `$KV.${stream.bucket}.${key}` });
    return { value: m?.header?.get(name) || undefined, seq: m?.seq ?? 0 };
  };
  /** A write on the spec key as an executor would make it, with an optional header, pinned to `rev`. */
  const writeSpec = async (f: Awaited<ReturnType<typeof attributedFreeze>>, value: unknown, header?: [string, string]) => {
    const nc = await connect({ servers: s.servers, authenticator: credsAuthenticator(new TextEncoder().encode(f.creds)), inboxPrefix: `_INBOX_${f.executor.key}` });
    try {
      const h = headers();
      if (header) h.set(header[0], header[1]);
      const cur = await f.recordsKv.get(f.specKey);
      return (await jetstream(nc).publish(`$KV.${recordsBucket(s.space)}.${f.specKey}`, new TextEncoder().encode(JSON.stringify(value)), { headers: h, expect: { lastSubjectSequence: cur?.revision ?? 0 } })).seq;
    } finally { await nc.close(); }
  };
  /** The op's signed spec write, landed after its executor's bound (so its own credential is expired): written
   *  on the harness's executor connection with the op's header, pinned to the current revision. */
  const landOpWrite = async (f: Awaited<ReturnType<typeof attributedFreeze>>) => {
    const stream = await s.recordsStream();
    const h = headers();
    h.set(REGISTRATION_OP_HEADER, opMark(f.opId, f.freezeToken));
    const cur = await f.recordsKv.get(f.specKey);
    return (await stream.jsm.jetstream().publish(`$KV.${stream.bucket}.${f.specKey}`, new TextEncoder().encode(JSON.stringify(f.value)), { headers: h, expect: { lastSubjectSequence: cur?.revision ?? 0 } })).seq;
  };
  const gateOf = async () => (await s.gate())!;
  // A refusing case leaves the gate frozen under its op and the repair's claim, so the next case could not
  // freeze it. The test holds that op's barrier and reopens at the gate's current revision, with the
  // registration revision at the spec's, as an operator's out-of-band repair would; no product path here.
  const reopenForNextCase = async (c: Awaited<ReturnType<typeof attributedFreeze>>) => {
    const g = await gateOf();
    const specRev = (await c.recordsKv.get(c.specKey))?.revision ?? g.row.registrationRevision;
    const ok = await c.barrier.reopen(g.revision, { generation: g.row.generation + 1, processEpoch: g.row.processEpoch, registrationRevision: specRev, nameAuthorityRevision: g.row.nameAuthorityRevision });
    if (!ok) throw new Error("the test could not reopen the gate a refusing case left frozen");
  };

  // 4b: no commit. The repair fences the spec at the same value and aborts at the fenced revision.
  let f = await attributedFreeze(s);
  let before = await gateOf();
  await wait((f.executor.exp + 62) * 1000 - Date.now());
  let r = await repair(s);
  let after = await gateOf();
  const fence = await leaderHeader(f.specKey, REPAIR_FENCE_HEADER);
  check("4b: no commit: the spec is fenced at the same value, tagged with this freeze, and the gate reopens at its revision with processEpoch unchanged",
    r === "ok" && after.row.state === "open" && after.row.registrationRevision === fence.seq && fence.value === opMark(f.opId, f.freezeToken)
      && after.row.processEpoch === before.row.processEpoch && after.row.generation === before.row.generation + 1, { r, after: after.row, fence });
  check("4b: a renewal then serves", (await refusal(renewDaemonEndpoint(s.target("4b"), spec()))) === "ok" && (await s.fetch()) === "ok");

  // 4c / 4l: the op's own signed spec write past the gate completes.
  f = await attributedFreeze(s);
  await writeSpec(f, f.value, [REGISTRATION_OP_HEADER, opMark(f.opId, f.freezeToken)]);
  await wait((f.executor.exp + 62) * 1000 - Date.now());
  r = await repair(s);
  after = await gateOf();
  check("4c / 4l: the op's own header and intent past the gate: the repair completes it",
    r === "ok" && after.row.state === "open" && after.row.processEpoch === (await gateOf()).row.processEpoch, { r, after: after.row });

  // 4l: no header, and another op's header: refuses, gate frozen.
  for (const [label, header] of [["no header", undefined], ["another op's header", [REGISTRATION_OP_HEADER, opMark(mintLifecycleUid(), 1)]]] as const) {
    f = await attributedFreeze(s);
    await writeSpec(f, f.value, header as [string, string] | undefined);
    await wait((f.executor.exp + 62) * 1000 - Date.now());
    r = await repair(s);
    check(`4l: an advanced spec with ${label}: the repair refuses and the gate stays frozen`, /did not write it/.test(r) && (await gateOf()).row.state === "frozen", r);
    await reopenForNextCase(f);
  }

  // 4f: an advanced spec with another value, signed by the op, still refuses.
  f = await attributedFreeze(s);
  await writeSpec(f, { ...(f.value as object), clusterDigests: ["sha256:" + "0".repeat(64)] }, [REGISTRATION_OP_HEADER, opMark(f.opId, f.freezeToken)]);
  await wait((f.executor.exp + 62) * 1000 - Date.now());
  r = await repair(s);
  check("4f: an advanced spec whose value is not the frozen intent refuses; gate frozen", /not the frozen intent/.test(r) && (await gateOf()).row.state === "frozen", r);
  await reopenForNextCase(f);

  // 4e: a repair that fenced and then crashed before its reopen: the next repair finds this freeze's own
  // fence and aborts at its revision, never completing; the resuming registration completes nothing either.
  f = await attributedFreeze(s);
  const gateBefore = await gateOf();
  const fencedRev = await writeSpec(f, f.value, [REPAIR_FENCE_HEADER, opMark(f.opId, f.freezeToken)]);
  const resumedSees = await completeFrozenRegistrationFromSpec(f.recordsKv, {
    endpoint: ARTIFACTS_ENDPOINT, instanceId: f.iid, barrier: f.barrier, freezeToken: f.freezeToken,
    gate: { generation: gateBefore.row.generation, processEpoch: gateBefore.row.processEpoch, registrationRevision: gateBefore.row.registrationRevision, nameAuthorityRevision: gateBefore.row.nameAuthorityRevision },
    op: { opId: f.opId, opToken: f.freezeToken, specDigest: specIntentDigest(f.value) }, stream: await s.recordsStream(),
  });
  await wait((f.executor.exp + 62) * 1000 - Date.now());
  r = await repair(s);
  after = await gateOf();
  check("4e: a fence left by a crashed repair is recognised by the resuming completer and the next repair, which aborts at the fenced revision",
    !resumedSees.completed && resumedSees.fenced?.outcome === "fenced" && r === "ok" && after.row.state === "open"
      && after.row.registrationRevision === fencedRev && after.row.processEpoch === gateBefore.row.processEpoch, { r, resumedSees, after: after.row, fencedRev });

  // 4x: the op's own spec write lands between the repair's decision read and its fence. The fence loses its
  // pin; the repair's claim is still the gate's, so it restarts from a fresh read, finds the commit and
  // completes it.
  f = await attributedFreeze(s);
  await wait((f.executor.exp + 62) * 1000 - Date.now());
  const lines: string[] = [];
  const landed = f;
  r = await repair(s, { log: (l) => lines.push(l), wrapStream: (st) => beforeFirstFence(st, async () => { await landOpWrite(landed); }) });
  after = await gateOf();
  check("4x: a lost spec-fence pin with this repair's claim current restarts from a fresh read and completes the op",
    r === "ok" && after.row.state === "open" && lines.some((l) => /attempt 1 lost a pin .*restarting from a fresh read, attempt 2 of 3/.test(l)), { r, after: after.row, lines });

  // 4y: the same lost pin, and meanwhile another repair claimed the gate: the repair stops at once and
  // writes nothing more, so the spec stays at the op's write and the gate stays frozen under the other claim.
  f = await attributedFreeze(s);
  await wait((f.executor.exp + 62) * 1000 - Date.now());
  const other = mintLifecycleUid();
  const raced = f;
  let specRevAfterOp = 0;
  r = await repair(s, { wrapStream: (st) => beforeFirstFence(st, async () => {
    specRevAfterOp = await landOpWrite(raced);
    const g = await gateOf();
    await claimFrozenRegistration(raced.kv, { endpoint: ARTIFACTS_ENDPOINT, instanceId: raced.iid, expectedRevision: g.revision,
      claim: { repairId: other, freezeToken: raced.freezeToken, executor: { principal: principalKey(DEV_OWNER, `eprep_${other}`).key, key: newIdentity().id, exp: Math.floor(Date.now() / 1000) + 600 } } });
  }) });
  after = await gateOf();
  check("4y: a lost pin under another repair's newer claim stops at once, raced, and writes nothing more",
    /no longer claimed by repair .* stops without re-claiming/.test(r) && after.row.state === "frozen" && after.row.op?.repairClaim?.repairId === other
      && (await f.recordsKv.get(f.specKey))?.revision === specRevAfterOp, { r, after: after.row, specRevAfterOp });
  await reopenForNextCase(f);

  // 4g: absent spec, as a first registration that froze before its spec write leaves it: the persisted
  // instance id moves to one with an open gate and no spec, and the attributed freeze is written there.
  const fresh = mintLifecycleUid();
  await s.store.put(daemonEndpointKey(s.space, ARTIFACTS_ENDPOINT, DAEMON_ENDPOINT_INSTANCE_KIND), fresh);
  await provisionEndpointGateOpen(await s.authKv(), { endpoint: ARTIFACTS_ENDPOINT, instanceId: fresh, principal: principalKey(DEV_OWNER, (await readDaemonEndpointServeId(s.store, s.space, ARTIFACTS_ENDPOINT))!).key });
  f = await attributedFreeze(s);
  await wait((f.executor.exp + 62) * 1000 - Date.now());
  r = await repair(s);
  const marker = await f.recordsKv.get(f.specKey);
  const markerFence = await leaderHeader(f.specKey, REPAIR_FENCE_HEADER);
  after = await gateOf();
  check("4g: an absent spec is fenced by a tagged delete marker and the abort reopens at revision 0",
    r === "ok" && marker?.operation === "DEL" && markerFence.value === opMark(f.opId, f.freezeToken) && after.row.state === "open" && after.row.registrationRevision === 0,
    { r, op: marker?.operation, after: after.row });
  check("4g: a renewal then registers over the marker and serves",
    (await refusal(bootstrapDaemonEndpoint(s.target("4g"), spec()))) === "ok" && (await s.fetch()) === "ok");
}

/** Cells 4i, 4j and 4q: claims. */
async function claims(s: Stack): Promise<void> {
  const f = await attributedFreeze(s);
  await wait((f.executor.exp + 62) * 1000 - Date.now());
  // 4q: a cursor that recorded keys, then a claim and a re-claim: a no-step attempt still refuses.
  await saveEndpointRepairCursor(f.kv, ARTIFACTS_ENDPOINT, f.iid, { v: 1, opId: f.opId, freezeToken: f.freezeToken, holders: [], verified: [], userKeys: [newIdentity().id], revokedKeys: [], verifiedKeys: [] }, null);
  const a = mintLifecycleUid(), b = mintLifecycleUid();
  const exec = (id: string, exp: number) => ({ principal: principalKey(DEV_OWNER, `eprep_${id}`).key, key: newIdentity().id, exp });
  const c1 = await claimFrozenRegistration(f.kv, { endpoint: ARTIFACTS_ENDPOINT, instanceId: f.iid, expectedRevision: f.freezeToken, claim: { repairId: a, freezeToken: f.freezeToken, executor: exec(a, 1) } });
  // 4i: the original's reopen, pinned to the freeze token, loses after the claim.
  const lost = await f.barrier.reopen(f.freezeToken, { generation: 99, processEpoch: 99, registrationRevision: 99, nameAuthorityRevision: 0 });
  check("4i: after the claim the original's token-pinned reopen fails; the gate stays frozen under the same op",
    c1 !== null && lost === false && (await s.gate())!.row.op?.opId === f.opId, { c1, lost });
  const c2 = await claimFrozenRegistration(f.kv, { endpoint: ARTIFACTS_ENDPOINT, instanceId: f.iid, expectedRevision: c1!, claim: { repairId: b, freezeToken: f.freezeToken, executor: exec(b, 1) } });
  const noStep = await repair(s, { revokeAtBroker: false });
  check("4q: across a claim and a re-claim, a no-step attempt of an op whose cursor recorded keys still refuses",
    c2 !== null && (noStep.includes(KEYED_CURSOR_WITHOUT_STEP) || /broker step/.test(noStep)) && (await s.gate())!.row.state === "frozen", noStep);
  // 4j: a stalled repair whose executor is still within its bound blocks a re-claim.
  const stalled = mintLifecycleUid();
  const cur = (await s.gate())!;
  await claimFrozenRegistration(f.kv, { endpoint: ARTIFACTS_ENDPOINT, instanceId: f.iid, expectedRevision: cur.revision, claim: { repairId: stalled, freezeToken: f.freezeToken, executor: exec(stalled, Math.floor(Date.now() / 1000) + 600) } });
  const blocked = await repair(s);
  check("4j: a stalled repair whose executor is not past its bound is not re-claimed; nothing is written",
    /prior repair/.test(blocked) && /not yet eligible/.test(blocked) && (await s.gate())!.row.op?.repairClaim?.repairId === stalled, blocked);
}

/** Cell 9: a legacy freeze refuses the renewal. */
async function legacyFreeze(s: Stack): Promise<void> {
  const kv = await s.authKv();
  const g = (await s.gate())!;
  await kv.update(epgateKey(ARTIFACTS_ENDPOINT, await s.instanceId()), JSON.stringify({ ...g.row, state: "frozen", op: { opId: mintLifecycleUid(), kind: "registration" } }), g.revision);
  const before = await servedKey(s);
  const refused = await refusal(renewDaemonEndpoint(s.target("legacy"), spec()));
  check("9: a legacy freeze refuses the renewal naming cotal down then cotal up; gate unchanged; nothing minted",
    /carries no executor attribution/.test(refused) && /cotal down/.test(refused) && (await s.gate())?.row.state === "frozen" && (await servedKey(s)) === before, refused);
}

/** Cell 10: a local clock ahead of the broker's does not move eligibility. */
async function brokerClock(s: Stack): Promise<void> {
  await freezeByS6(s);
  const frozen = (await s.gate())!;
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60_000;
  let refused: unknown;
  try { await renewDaemonEndpoint(s.target("clock"), spec()); } catch (e) { refused = e; } finally { Date.now = realNow; }
  check("10: a repairer whose local clock is ahead still refuses before the broker's bound, writing nothing",
    refused instanceof HealNotYetEligible && (await s.gate())?.revision === frozen.revision, (refused as Error | undefined)?.message);
}

/** Cell 4o: a registration whose executor ended publishes nothing. */
async function endedExecutor(s: Stack): Promise<void> {
  // A 1 s executor is already inside the 5 s push guard when it is minted, so the registration's broker
  // step refuses before it re-signs or saves the claim, writes the unconfirmed note or sends anything.
  // The refusal reaches the caller as the Phase 2 refusal it is: the gate is left frozen and no new spec
  // is published.
  const note = join(authDir(s.root), `${spaceSegment(s.space)}.claims-unconfirmed.json`);
  const claimBefore = (await s.savedAuth()).account.jwt;
  const reg = await refusal(bootstrapDaemonEndpoint(s.target("short", 1), spec()));
  const claimAfter = (await s.savedAuth()).account.jwt;
  // The broker step logs this line only once the broker answered "jwt updated", so its absence shows
  // that nothing reached the broker.
  const pushed = s.logs.filter((l) => l.startsWith("short: ") && /key\(s\) revoked in .* applied it/.test(l));
  check("4o: a registration whose executor ends before its push publishes nothing, and says so",
    /executor has ended, so it publishes nothing/.test(reg) && /gate is left frozen/.test(reg) && !existsSync(note) && pushed.length === 0
      && claimAfter === claimBefore && (await s.gate())?.row.state === "frozen", { reg, pushed, claimChanged: claimAfter !== claimBefore });
}

/** Cell 4w: a ready write that fails after a good adoption names the stale status, not the adoption. */
async function readyWriteFails(s: Stack): Promise<void> {
  // The adoption is held while the test stores a status at a later epoch, so the renewal's own ready write
  // is refused as below the stored epoch after the daemon has bound the new credential.
  const kv = await s.recordsKv();
  const key = recordStatusKey(RECORD_KINDS.svc, [ARTIFACTS_ENDPOINT, await s.instanceId()]);
  const stored = (await kv.get(key))!;
  const value = JSON.parse(new TextDecoder().decode(stored.value)) as { epoch: number };
  await s.admin.requestDeliveryAdmin("artifactHolders", { endpoint: ARTIFACTS_ENDPOINT }, 120_000).catch(() => undefined);
  const release = holdNextAdoption(s);
  const hold = s.holds[s.holds.length - 1]!;
  let err: unknown;
  const renewal = renewDaemonEndpoint(s.target("ready"), spec()).catch((e) => { err = e; });
  await hold.reached;
  await kv.put(key, new TextEncoder().encode(JSON.stringify({ ...value, epoch: value.epoch + 1_000 })));
  release();
  await renewal;
  const state = await s.serveState();
  check("4w: a ready write failing after a good adoption says the endpoint is bound and serving and only its status is stale",
    err instanceof ReadyWriteFailed && !(err instanceof PostReopenFailure) && /bound and serving at epoch \d+; only its ready status is stale/.test((err as Error).message)
      && typeof state === "object" && state.bound === true && state.connection === "serving", { err: (err as Error | undefined)?.message, state });
}

const RUNS: [string, (s: Stack) => Promise<void>][] = [
  ["a", healAfterBound], ["b", liveExecutor], ["c", keyBindings], ["d", healWhileRailHeld], ["e", bootstrapWaits],
  ["f", fenceOutcomes], ["j", claims], ["g", legacyFreeze], ["h", brokerClock], ["i", endedExecutor], ["k", readyWriteFails],
];
for (const [label, run] of RUNS) {
  let s: Stack | undefined;
  try {
    s = await stack(label, TTL);
    await run(s);
  } catch (e) {
    check(`${run.name}: the cells ran to completion`, false, (e as Error).stack ?? String(e));
  } finally {
    await s?.close().catch(() => {});
  }
}

finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
