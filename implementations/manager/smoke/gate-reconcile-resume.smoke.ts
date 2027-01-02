/**
 * #1064: a crashed gate repair resumes from durable holder-verification progress.
 *
 * RED-FIRST CONTROL: exact origin/main 229f69b054cf781aabdbf4f08ec471482ec201b1 called holder1
 * again on retry after holder2's verification was interrupted. This maintained smoke stages the same
 * residue through the shipped gate APIs and requires holder1 to be skipped only from a cursor bound
 * to the exact registration op, frozen-gate KV revision, and sorted holder set.
 *
 * It also proves the freeze-holder liveness guard runs on every attempt, the holders a shared sweep
 * verified are persisted even when another holder in it is not, an interrupted sweep persists none,
 * a mismatched later freeze restarts from zero, failed cleanup cannot authorize that later freeze,
 * and the executor grant names one exact repair key. A repair with no broker revocation step refuses a
 * cursor its own op left with keys for that step, and is not held back by one an earlier op left.
 *
 * Run: pnpm smoke:gate-reconcile-resume
 */
import type { KV } from "@nats-io/kv";
import { Bucket } from "@nats-io/kv/internal";
import {
  DEV_OWNER,
  endpointRegistrationBarrier,
  epAuthBucket,
  epgateKey,
  eprepairKey,
  loadEndpointRepairCursor,
  mintLifecycleUid,
  newIdentity,
  parseEndpointGate,
  permissionsFor,
  principalKey,
  provisionEndpointGateOpen,
  repairCursorMatches,
  saveEndpointRepairCursor,
  serveIssuanceGateKv,
} from "@cotal-ai/core";
import { GateReconcileRefused, reconcileEndpointGate } from "../src/reconcile-gate.js";
import { createSuite } from "@cotal-ai/smoke-kit";

const casLoss = (message = "wrong last sequence") => Object.assign(new Error(message), { code: 10071 });
const enc = new TextEncoder();
const dec = new TextDecoder();
type Stored = { value: Uint8Array; revision: number; operation: "PUT" | "DEL"; created: Date };

function memKv(): KV & {
  dump: (key: string) => Stored | undefined;
  writes: Array<{ key: string; value: string; revision: number }>;
  failDelete: number;
} {
  const store = new Map<string, Stored>();
  const writes: Array<{ key: string; value: string; revision: number }> = [];
  let sequence = 0;
  const self = Object.assign(Object.create(Bucket.prototype), {
    failDelete: 0,
    bucket: "mem-kv",
    stream: "KV_mem-kv",
    _buildCC: (filter: string | string[]) => ({ filter_subject: Array.isArray(filter) ? filter[0] ?? ">" : filter }),
    jmToWatchEntry: (m: { key: string; value: Uint8Array; revision: number; operation: "PUT" | "DEL" }) => ({
      bucket: "mem-kv",
      key: m.key,
      value: m.value,
      revision: m.revision,
      operation: m.operation,
      delta: 0,
      created: new Date(),
      length: m.value.byteLength,
      rawKey: m.key,
      isUpdate: false,
      string: () => dec.decode(m.value),
      json: () => JSON.parse(dec.decode(m.value)),
    }),
    jsm: {
      getConnection: () => ({ isClosed: () => false, isDraining: () => false }),
      consumers: {
        delete: async () => true,
      },
    },
    js: {
      consumers: {
        getPushConsumer: async (_stream: string, cc: { filter_subject?: string }) => {
          const prefix = typeof cc.filter_subject === "string" ? cc.filter_subject.replace(/>$/, "") : "";
          const matching = [...store.entries()].filter(([key]) => !prefix || key.startsWith(prefix));
          return {
            api: { add: async () => ({}) },
            name: "mem-scan-consumer",
            info: async () => ({ num_pending: matching.length }),
            consume: async () => {
              let idx = 0;
              return {
                stop: () => {},
                close: async () => {},
                [Symbol.asyncIterator]: async function* () {
                  for (const [key, stored] of matching) {
                    idx++;
                    yield {
                      key,
                      value: stored.value,
                      revision: stored.revision,
                      operation: stored.operation,
                      info: { pending: matching.length - idx },
                    };
                  }
                },
              };
            },
          };
        },
      },
    },
    get: async (key: string) => store.get(key),
    create: async (key: string, value: Uint8Array) => {
      const current = store.get(key);
      if (current?.operation === "PUT") throw casLoss(`create ${key}`);
      const revision = ++sequence;
      store.set(key, { value, revision, operation: "PUT", created: new Date() });
      writes.push({ key, value: dec.decode(value), revision });
      return revision;
    },
    put: async (key: string, value: Uint8Array, opts?: { previousSeq?: number }) => {
      const current = store.get(key);
      if (opts?.previousSeq !== undefined && (current?.revision ?? 0) !== opts.previousSeq)
        throw casLoss(`put ${key}`);
      const revision = ++sequence;
      store.set(key, { value, revision, operation: "PUT", created: new Date() });
      writes.push({ key, value: dec.decode(value), revision });
      return revision;
    },
    update: async (key: string, value: Uint8Array, expected: number) => {
      const current = store.get(key);
      if (!current || current.revision !== expected) throw casLoss(`update ${key}`);
      const revision = ++sequence;
      store.set(key, { value, revision, operation: "PUT", created: new Date() });
      writes.push({ key, value: dec.decode(value), revision });
      return revision;
    },
    delete: async (key: string, opts?: { previousSeq?: number }) => {
      if (self.failDelete > 0) {
        self.failDelete--;
        throw new Error(`simulated cleanup drop for ${key}`);
      }
      const current = store.get(key);
      if (opts?.previousSeq !== undefined && current?.revision !== opts.previousSeq)
        throw casLoss(`delete ${key}`);
      store.set(key, { value: enc.encode(""), revision: ++sequence, operation: "DEL", created: new Date() });
    },
    keys: async (filter?: string) => {
      const prefix = typeof filter === "string" ? filter.replace(/>$/, "") : "";
      const keys = [...store.entries()]
        .filter(([key, value]) => value.operation === "PUT" && (!prefix || key.startsWith(prefix)))
        .map(([key]) => key);
      return (async function* () { for (const key of keys) yield key; })();
    },
    dump: (key: string) => store.get(key),
    writes,
  });
  return self as unknown as ReturnType<typeof memKv>;
}

const { check, finish, passed, failed } = createSuite();

const SPACE = "resume1064";
const ENDPOINT = "manager";
const freezeHolder = principalKey(DEV_OWNER, "resumezzfreeze").key;
const holder1 = principalKey(DEV_OWNER, "resumeaholder1").key;
const holder2 = principalKey(DEV_OWNER, "resumebholder2").key;
const holder3 = principalKey(DEV_OWNER, "resumecHolder3").key;
const expectedHolders = [holder1, holder2, holder3, freezeHolder].sort();

async function stage(kv: KV, instanceId: string, holderPrincipal: string): Promise<void> {
  await serveIssuanceGateKv(kv, SPACE, { endpoint: ENDPOINT, instanceId }).stage({
    credentialId: mintLifecycleUid(),
    credentialKey: "",
    holderPrincipal,
    endpoint: ENDPOINT,
    lifecycleUid: instanceId,
    sourceChain: ["root"],
    state: "active",
    exp: Math.floor(Date.now() / 1000) + 3600,
    generation: 0,
    processEpoch: 0,
    registrationRevision: 0,
    nameAuthorityRevision: 0,
  });
}

async function freeze(kv: KV, instanceId: string, opId: string): Promise<number> {
  const observed = await serveIssuanceGateKv(kv, SPACE, { endpoint: ENDPOINT, instanceId }).observe();
  if (!observed) throw new Error("gate missing before freeze");
  const token = await endpointRegistrationBarrier(kv, SPACE, { endpoint: ENDPOINT, instanceId, opId }).freeze(observed.revision);
  if (token === null) throw new Error("freeze lost its CAS");
  return token;
}

function gateState(kv: ReturnType<typeof memKv>, instanceId: string): string {
  const key = epgateKey(ENDPOINT, instanceId);
  const entry = kv.dump(key);
  return entry?.operation === "PUT" ? parseEndpointGate(entry.value, key).state : "missing";
}

async function attempt(
  kv: KV,
  instanceId: string,
  probe: (principal: string) => Promise<{ state: "gone"; detail: string }>,
  evict: (principal: string) => Promise<boolean>,
) {
  // The repair verify-evicts its holders as one set. This fake answers that set one principal at a
  // time, so a throw for any of them interrupts the whole sweep, as a dropped link does.
  const evictHolders = async (holders: readonly string[]) => {
    const verified: boolean[] = [];
    for (const h of holders) verified.push(await evict(h));
    return verified;
  };
  try {
    return { ok: true as const, report: await reconcileEndpointGate({
      kv, space: SPACE, endpoint: ENDPOINT, instanceId, probeHolder: probe, evictHolders, log: () => {},
      recordsKv: kv,
    }) };
  } catch (error) {
    if (error instanceof GateReconcileRefused)
      return { ok: false as const, condition: error.condition, message: error.message };
    throw error;
  }
}

console.log("A. a partial sweep persists its verified holders; an interrupted sweep persists none");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  const opId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  await stage(kv, instanceId, holder1);
  await stage(kv, instanceId, holder2);
  await stage(kv, instanceId, holder3);
  const freezeToken = await freeze(kv, instanceId, opId);

  let probes = 0;
  const firstCalls: string[] = [];
  const first = await attempt(
    kv,
    instanceId,
    async (principal) => { probes++; return { state: "gone", detail: `affirmed ${principal}` }; },
    async (principal) => {
      firstCalls.push(principal);
      if (principal === holder2) throw new Error("simulated link drop during the shared sweep");
      return true;
    },
  );
  check("the interrupted attempt is a named eviction-unverified refusal", !first.ok && first.condition === "eviction-unverified", first);
  check("the gate remains frozen after the interruption", gateState(kv, instanceId) === "frozen", gateState(kv, instanceId));
  check("an interrupted sweep verifies nothing, so no holder is reported completed", !first.ok && /0 completed, 4 remaining/.test(first.message), first);
  const restarted = await loadEndpointRepairCursor(kv, ENDPOINT, instanceId);
  check("the cursor is bound to this freeze and records no verified holder", restarted?.cursor.freezeToken === freezeToken && restarted.cursor.opId === opId &&
    JSON.stringify(restarted.cursor.holders) === JSON.stringify(expectedHolders) && restarted.cursor.verified.length === 0, restarted);

  const partialCalls: string[] = [];
  const partial = await attempt(
    kv,
    instanceId,
    async (principal) => { probes++; return { state: "gone", detail: `re-affirmed ${principal}` }; },
    async (principal) => { partialCalls.push(principal); return principal !== holder2; },
  );
  check("one sweep answers every required holder", JSON.stringify(partialCalls) === JSON.stringify(expectedHolders), partialCalls);
  check("an unverified holder refuses and names the durable counts", !partial.ok && partial.condition === "eviction-unverified" &&
    /3 completed, 1 remaining/.test(partial.message) && partial.message.includes(holder2), partial);
  const stored = await loadEndpointRepairCursor(kv, ENDPOINT, instanceId);
  check("the verified holders of the partial sweep are persisted", stored?.cursor.freezeToken === freezeToken && stored.cursor.opId === opId &&
    JSON.stringify(stored.cursor.verified) === JSON.stringify([holder1, holder3, freezeHolder].sort()), stored);

  const retryCalls: string[] = [];
  const retry = await attempt(
    kv,
    instanceId,
    async (principal) => { probes++; return { state: "gone", detail: `re-affirmed ${principal}` }; },
    async (principal) => { retryCalls.push(principal); return true; },
  );
  check("the freeze-holder liveness probe ran on every attempt", probes === 3, probes);
  check("retry skips the durable holders and verifies only the remaining one", JSON.stringify(retryCalls) === JSON.stringify([holder2]), retryCalls);
  check("retry reports three completed before, one completed now, and zero remaining", retry.ok &&
    JSON.stringify(retry.report.holdersVerifiedBeforeAttempt) === JSON.stringify([holder1, holder3, freezeHolder].sort()) &&
    JSON.stringify(retry.report.holdersVerifiedThisAttempt) === JSON.stringify([holder2]) &&
    retry.report.holdersRemaining.length === 0, retry);
  check("the gate reopens only after all current holders verify", retry.ok && gateState(kv, instanceId) === "open", retry);
  check("successful cleanup leaves no live repair cursor", retry.ok && retry.report.repairCursorCleanup === "deleted" &&
    (await loadEndpointRepairCursor(kv, ENDPOINT, instanceId)) === null, kv.dump(eprepairKey(ENDPOINT, instanceId)));
}

console.log("B. failed cleanup cannot authorize a later freeze");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  await stage(kv, instanceId, holder1);
  await stage(kv, instanceId, holder2);
  const firstOp = mintLifecycleUid();
  const firstToken = await freeze(kv, instanceId, firstOp);
  kv.failDelete = 1;
  const firstCalls: string[] = [];
  const first = await attempt(kv, instanceId, async () => ({ state: "gone", detail: "first freeze holder gone" }), async (p) => { firstCalls.push(p); return true; });
  const retained = await loadEndpointRepairCursor(kv, ENDPOINT, instanceId);
  check("the gate still reopens when post-reopen cursor cleanup fails", first.ok && first.report.repairCursorCleanup === "retained" && gateState(kv, instanceId) === "open", first);
  check("failed cleanup retains a cursor bound to the old freeze only", retained?.cursor.freezeToken === firstToken && retained.cursor.opId === firstOp &&
    retained.cursor.verified.length === retained.cursor.holders.length, retained);

  const secondOp = mintLifecycleUid();
  const secondToken = await freeze(kv, instanceId, secondOp);
  let probes = 0;
  const secondCalls: string[] = [];
  const second = await attempt(kv, instanceId, async () => { probes++; return { state: "gone", detail: "later freeze holder gone" }; }, async (p) => { secondCalls.push(p); return true; });
  check("the later freeze has a distinct observed gate revision", secondToken !== firstToken, { firstToken, secondToken });
  check("the later freeze runs liveness and restarts verification from zero", probes === 1 && second.ok &&
    second.report.holdersVerifiedBeforeAttempt.length === 0 && JSON.stringify(secondCalls) === JSON.stringify([holder1, holder2, freezeHolder]), { probes, secondCalls, second });
  check("a retained old cursor cannot authorize the later reopen", second.ok && second.report.holdersVerifiedThisAttempt.length === 3 && second.report.holdersRemaining.length === 0, second);
}

console.log("C. cursor binding and executor authority are exact");
{
  const cursor = { v: 1 as const, opId: mintLifecycleUid(), freezeToken: 10, holders: expectedHolders, verified: [holder1] };
  check("the same op, freeze revision, and sorted holder set match", repairCursorMatches(cursor, { opId: cursor.opId, freezeToken: 10, holders: [...expectedHolders].reverse() }));
  check("a foreign op does not match", !repairCursorMatches(cursor, { opId: mintLifecycleUid(), freezeToken: 10, holders: expectedHolders }));
  check("a foreign freeze revision does not match", !repairCursorMatches(cursor, { opId: cursor.opId, freezeToken: 11, holders: expectedHolders }));
  check("a changed holder set does not match", !repairCursorMatches(cursor, { opId: cursor.opId, freezeToken: 10, holders: expectedHolders.slice(1) }));

  const instanceId = mintLifecycleUid();
  const sibling = mintLifecycleUid();
  const permissions = permissionsFor(
    "endpoint-serve-executor",
    SPACE,
    { owner: DEV_OWNER, actor: "repair_exec", connId: "repairconn0123456789", lifecycleUid: mintLifecycleUid() },
    { endpointServeExecutor: { endpoint: ENDPOINT, instanceId } },
  );
  const publish = ((permissions.pub as { allow?: string[] } | undefined)?.allow ?? []);
  const exact = `$KV.${epAuthBucket(SPACE)}.${eprepairKey(ENDPOINT, instanceId)}`;
  const foreign = `$KV.${epAuthBucket(SPACE)}.${eprepairKey(ENDPOINT, sibling)}`;
  check("the executor can write exactly its one repair cursor key", publish.includes(exact), publish);
  check("the executor has no wildcard or sibling repair-key grant", !publish.includes(foreign) && !publish.some((row: string) => row.includes("eprepair") && row.includes(">")), publish);
}

console.log("D. a repair with no broker step refuses a cursor its op keyed for that step");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  await stage(kv, instanceId, holder1);
  const opId = mintLifecycleUid();
  const freezeToken = await freeze(kv, instanceId, opId);
  const holders = [holder1, freezeHolder].sort();
  const userKey = newIdentity().id;
  const keyed = { v: 1 as const, opId, freezeToken, holders, verified: [], userKeys: [userKey], revokedKeys: [userKey], verifiedKeys: [] };
  await saveEndpointRepairCursor(kv, ENDPOINT, instanceId, keyed, null);
  const calls: string[] = [];
  const refused = await attempt(kv, instanceId, async () => ({ state: "gone", detail: "freeze holder gone" }), async (p) => { calls.push(p); return true; });
  check("a keyed cursor of this op refuses a repair that composes no broker step", !refused.ok && refused.condition === "broker-revocation-refused" &&
    /recorded superseded keys for broker revocation/.test(refused.message), refused);
  const kept = await loadEndpointRepairCursor(kv, ENDPOINT, instanceId);
  check("the refusal evicts nothing, keeps the gate frozen and keeps the keyed cursor", calls.length === 0 && gateState(kv, instanceId) === "frozen" &&
    JSON.stringify(kept?.cursor.userKeys) === JSON.stringify([userKey]), { calls, gate: gateState(kv, instanceId), kept });

  // A keyed cursor an earlier op left (its gate reopened, its cleanup failed) binds that op only.
  await saveEndpointRepairCursor(kv, ENDPOINT, instanceId, { ...keyed, opId: mintLifecycleUid() }, kept!.revision);
  const later = await attempt(kv, instanceId, async () => ({ state: "gone", detail: "freeze holder gone" }), async () => true);
  check("a keyed cursor of an earlier op does not hold back this op's repair", later.ok && gateState(kv, instanceId) === "open", later);
}

const EXPECTED = 26;
check(`every cell ran (${EXPECTED} before the sentinel)`, passed() + failed() === EXPECTED, { passed: passed(), failed: failed() });
console.log(`\nGATE-RECONCILE RESUME SMOKE ${failed() === 0 ? "OK" : "FAILED"} (${passed()} passed, ${failed()} failed)`);
finish();
