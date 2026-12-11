/**
 * A crashed gate repair is retried as a whole: every attempt verifies every holder (SPEC 13.1).
 *
 * This suite used to require the retry to skip the holders an earlier attempt of the same op had
 * verified, from a cursor that listed them (#1064). That cursor grew with the credential family until
 * it no longer fit the broker's max_payload and the registration could never complete; the access
 * ruling on that outage removed the skip. The retry now asks for every holder again.
 *
 * It also proves the freeze-holder liveness guard runs on every attempt, a refused attempt leaves a
 * record bound to its op and of bounded size, failed cleanup cannot affect a later freeze, and the
 * executor grant names one exact repair key. A repair with no broker revocation step refuses a
 * record its own op left with keys for that step, and is not held back by one an earlier op left.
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
  loadEndpointRepairRecord,
  mintLifecycleUid,
  newIdentity,
  parseEndpointGate,
  permissionsFor,
  principalKey,
  provisionEndpointGateOpen,
  repairInventory,
  serveIssuanceGateKv,
} from "@cotal-ai/core";
import { GateReconcileRefused, reconcileEndpointGate } from "../src/reconcile-gate.js";
import { createSuite } from "@cotal-ai/smoke-kit";

const casLoss = (message = "wrong last sequence") => Object.assign(new Error(message), { code: 10071 });
const enc = new TextEncoder();
const dec = new TextDecoder();
type Stored = { value: Uint8Array; revision: number; operation: "PUT" | "DEL" };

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
      store.set(key, { value, revision, operation: "PUT" });
      writes.push({ key, value: dec.decode(value), revision });
      return revision;
    },
    put: async (key: string, value: Uint8Array, opts?: { previousSeq?: number }) => {
      const current = store.get(key);
      if (opts?.previousSeq !== undefined && (current?.revision ?? 0) !== opts.previousSeq)
        throw casLoss(`put ${key}`);
      const revision = ++sequence;
      store.set(key, { value, revision, operation: "PUT" });
      writes.push({ key, value: dec.decode(value), revision });
      return revision;
    },
    update: async (key: string, value: Uint8Array, expected: number) => {
      const current = store.get(key);
      if (!current || current.revision !== expected) throw casLoss(`update ${key}`);
      const revision = ++sequence;
      store.set(key, { value, revision, operation: "PUT" });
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
      store.set(key, { value: enc.encode(""), revision: ++sequence, operation: "DEL" });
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

console.log("A. after an interrupted and a partial sweep, the retry verifies every holder again");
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
  const first = await attempt(
    kv,
    instanceId,
    async (principal) => { probes++; return { state: "gone", detail: `affirmed ${principal}` }; },
    async (principal) => {
      if (principal === holder2) throw new Error("simulated link drop during the shared sweep");
      return true;
    },
  );
  check("the interrupted attempt is a named eviction-unverified refusal", !first.ok && first.condition === "eviction-unverified", first);
  check("the gate remains frozen after the interruption", gateState(kv, instanceId) === "frozen", gateState(kv, instanceId));
  const restarted = await loadEndpointRepairRecord(kv, ENDPOINT, instanceId);
  check("the record is bound to this freeze, counts the holders, and lists none of them", restarted?.record.v === 2 && restarted.record.freezeToken === freezeToken &&
    restarted.record.opId === opId && restarted.record.holders.count === expectedHolders.length &&
    restarted.record.holders.digest === repairInventory("holders", expectedHolders).digest, restarted);

  const partialCalls: string[] = [];
  const partial = await attempt(
    kv,
    instanceId,
    async (principal) => { probes++; return { state: "gone", detail: `re-affirmed ${principal}` }; },
    async (principal) => { partialCalls.push(principal); return principal !== holder2; },
  );
  check("one sweep answers every required holder", JSON.stringify(partialCalls) === JSON.stringify(expectedHolders), partialCalls);
  check("an unverified holder refuses and names it", !partial.ok && partial.condition === "eviction-unverified" && partial.message.includes(holder2), partial);

  const retryCalls: string[] = [];
  const retry = await attempt(
    kv,
    instanceId,
    async (principal) => { probes++; return { state: "gone", detail: `re-affirmed ${principal}` }; },
    async (principal) => { retryCalls.push(principal); return true; },
  );
  check("the freeze-holder liveness probe ran on every attempt", probes === 3, probes);
  check("the retry verifies every holder again, skipping none", JSON.stringify(retryCalls) === JSON.stringify(expectedHolders), retryCalls);
  check("the retry reports nothing verified before it and every holder verified by it", retry.ok &&
    retry.report.holdersVerifiedBeforeAttempt.length === 0 &&
    JSON.stringify([...retry.report.holdersVerifiedThisAttempt].sort()) === JSON.stringify(expectedHolders) &&
    retry.report.holdersRemaining.length === 0, retry);
  check("the gate reopens only after all current holders verify", retry.ok && gateState(kv, instanceId) === "open", retry);
  check("successful cleanup leaves no live repair record", retry.ok && retry.report.repairCursorCleanup === "deleted" &&
    (await loadEndpointRepairRecord(kv, ENDPOINT, instanceId)) === null, kv.dump(eprepairKey(ENDPOINT, instanceId)));
}

console.log("B. a record retained by failed cleanup does not affect a later freeze");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  await stage(kv, instanceId, holder1);
  await stage(kv, instanceId, holder2);
  const firstOp = mintLifecycleUid();
  const firstToken = await freeze(kv, instanceId, firstOp);
  kv.failDelete = 1;
  const first = await attempt(kv, instanceId, async () => ({ state: "gone", detail: "first freeze holder gone" }), async () => true);
  const retained = await loadEndpointRepairRecord(kv, ENDPOINT, instanceId);
  check("the gate still reopens when post-reopen record cleanup fails", first.ok && first.report.repairCursorCleanup === "retained" && gateState(kv, instanceId) === "open", first);
  check("failed cleanup retains a record bound to the old freeze only", retained?.record.freezeToken === firstToken && retained.record.opId === firstOp, retained);

  const secondOp = mintLifecycleUid();
  const secondToken = await freeze(kv, instanceId, secondOp);
  let probes = 0;
  const secondCalls: string[] = [];
  const second = await attempt(kv, instanceId, async () => { probes++; return { state: "gone", detail: "later freeze holder gone" }; }, async (p) => { secondCalls.push(p); return true; });
  check("the later freeze has a distinct observed gate revision", secondToken !== firstToken, { firstToken, secondToken });
  check("the later freeze runs liveness and verifies every holder", probes === 1 && second.ok &&
    second.report.holdersVerifiedBeforeAttempt.length === 0 && JSON.stringify(secondCalls) === JSON.stringify([holder1, holder2, freezeHolder]), { probes, secondCalls, second });
  check("the later freeze reopens after its own verification", second.ok && second.report.holdersVerifiedThisAttempt.length === 3 && second.report.holdersRemaining.length === 0, second);
}

console.log("C. the record inventory is exact and the executor authority is one key");
{
  const digest = (h: string[]) => repairInventory("holders", h).digest;
  check("the same sorted holder set has the same inventory digest", digest(expectedHolders) === digest([...expectedHolders]));
  check("a changed holder set has another digest", digest(expectedHolders) !== digest(expectedHolders.slice(1)));
  check("holders and keys never share a digest for the same items", repairInventory("holders", expectedHolders).digest !== repairInventory("keys", expectedHolders).digest);
  let unsorted: string;
  try { repairInventory("holders", [...expectedHolders].reverse()); unsorted = "accepted"; } catch (e) { unsorted = (e as Error).message; }
  check("an unsorted inventory is refused rather than reordered", unsorted !== "accepted", unsorted);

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
  check("the executor can write exactly its one repair record key", publish.includes(exact), publish);
  check("the executor has no wildcard or sibling repair-key grant", !publish.includes(foreign) && !publish.some((row: string) => row.includes("eprepair") && row.includes(">")), publish);
}

console.log("D. a repair with no broker step refuses a record its op keyed for that step");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  await stage(kv, instanceId, holder1);
  const opId = mintLifecycleUid();
  const freezeToken = await freeze(kv, instanceId, opId);
  const holders = [holder1, freezeHolder].sort();
  const userKey = newIdentity().id;
  // The keyed record an earlier release's attempt of this op left.
  const keyed = { v: 1, opId, freezeToken, holders, verified: [], userKeys: [userKey], revokedKeys: [userKey], verifiedKeys: [] };
  const recordKey = eprepairKey(ENDPOINT, instanceId);
  await kv.put(recordKey, enc.encode(JSON.stringify(keyed)));
  const calls: string[] = [];
  const refused = await attempt(kv, instanceId, async () => ({ state: "gone", detail: "freeze holder gone" }), async (p) => { calls.push(p); return true; });
  check("a keyed record of this op refuses a repair that composes no broker step", !refused.ok && refused.condition === "broker-revocation-refused" &&
    /recorded superseded keys for broker revocation/.test(refused.message), refused);
  const kept = await loadEndpointRepairRecord(kv, ENDPOINT, instanceId);
  check("the refusal evicts nothing, keeps the gate frozen and keeps the keyed record", calls.length === 0 && gateState(kv, instanceId) === "frozen" &&
    kept?.record.keyedRequired === true, { calls, gate: gateState(kv, instanceId), kept });

  // A keyed record an earlier op left (its gate reopened, its cleanup failed) binds that op only.
  await kv.put(recordKey, enc.encode(JSON.stringify({ ...keyed, opId: mintLifecycleUid() })), { previousSeq: kept!.revision });
  const later = await attempt(kv, instanceId, async () => ({ state: "gone", detail: "freeze holder gone" }), async () => true);
  check("a keyed record of an earlier op does not hold back this op's repair", later.ok && gateState(kv, instanceId) === "open", later);
}

const EXPECTED = 24;
check(`every cell ran (${EXPECTED} before the sentinel)`, passed() + failed() === EXPECTED, { passed: passed(), failed: failed() });
console.log(`\nGATE-RECONCILE RESUME SMOKE ${failed() === 0 ? "OK" : "FAILED"} (${passed()} passed, ${failed()} failed)`);
finish();
