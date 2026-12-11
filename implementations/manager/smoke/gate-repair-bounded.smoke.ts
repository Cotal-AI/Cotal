/**
 * The registration repair cursor must not grow with the credential family, and every attempt must run
 * the whole barrier (the access ruling on the retired-rows outage, SPEC 13.1 draft). Red on today's
 * code where noted; each cell names what it expects.
 *
 *  T1 An oversized frozen v1 cursor of the frozen op (the stuck field case: a cursor over the
 *     broker's max_payload) leads the next attempt to a new full pass that reopens the gate, and the
 *     record it writes stays under a fixed size whatever the holder count. Red today: the attempt
 *     resumes the v1 cursor and every save carries every holder.
 *  T2 A keyed record of this op (an earlier attempt committed to broker revocation, here a v1 cursor
 *     with `userKeys: []`) meeting an attempt that composes no broker step refuses, evicts nothing and
 *     keeps the gate frozen. Green today; it must stay green.
 *  T3 An interrupted broker publication refuses, keeps the gate frozen, and leaves durable evidence,
 *     written before the publication, that this op requires the keyed step: a following attempt with
 *     no step refuses. Green today; it must stay green.
 *  T4 After a partial sweep, the next attempt re-verifies EVERY holder; nothing is skipped because an
 *     earlier attempt verified it. Red today: the retry skips the verified holders.
 *  T5 A record of a later version, met by this release's reader, refuses: the registration barrier and
 *     the repair both fail closed and the gate stays frozen. Green today (v !== 1 refuses); it must
 *     stay green once the record changes.
 *
 * The KV is an in-memory bucket with the client's CAS semantics and a per-message size limit equal
 * to nats-server's default max_payload, so a write the broker would refuse is refused here.
 *
 * Run: pnpm smoke:gate-repair-bounded
 */
import type { KV } from "@nats-io/kv";
import { Bucket } from "@nats-io/kv/internal";
import {
  DEV_OWNER,
  endpointRegistrationBarrier,
  eprepairKey,
  epgateKey,
  loadEndpointRepairRecord,
  mintLifecycleUid,
  newIdentity,
  parseEndpointGate,
  principalKey,
  provisionEndpointGateOpen,
  serveIssuanceGateKv,
} from "@cotal-ai/core";
import { GateReconcileRefused, reconcileEndpointGate } from "../src/reconcile-gate.js";
import { createSuite } from "@cotal-ai/smoke-kit";

/** nats-server's default max_payload. */
const MAX_PAYLOAD = 1_048_576;
/** A record that does not grow with the family stays under this, whatever the holder count. */
const BOUNDED_RECORD_BYTES = 4_096;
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
      if (value.byteLength > MAX_PAYLOAD) throw new Error("'payload' max_payload size exceeded");
      const current = store.get(key);
      if (current?.operation === "PUT") throw casLoss(`create ${key}`);
      const revision = ++sequence;
      store.set(key, { value, revision, operation: "PUT" });
      writes.push({ key, value: dec.decode(value), revision });
      return revision;
    },
    put: async (key: string, value: Uint8Array, opts?: { previousSeq?: number }) => {
      if (value.byteLength > MAX_PAYLOAD) throw new Error("'payload' max_payload size exceeded");
      const current = store.get(key);
      if (opts?.previousSeq !== undefined && (current?.revision ?? 0) !== opts.previousSeq)
        throw casLoss(`put ${key}`);
      const revision = ++sequence;
      store.set(key, { value, revision, operation: "PUT" });
      writes.push({ key, value: dec.decode(value), revision });
      return revision;
    },
    update: async (key: string, value: Uint8Array, expected: number) => {
      if (value.byteLength > MAX_PAYLOAD) throw new Error("'payload' max_payload size exceeded");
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

const SPACE = "bounded1";
const ENDPOINT = "manager";
const freezeHolder = principalKey(DEV_OWNER, "boundedzzfreeze").key;

async function stage(kv: KV, instanceId: string, holderPrincipal: string, credentialKey = ""): Promise<string> {
  const credentialId = mintLifecycleUid();
  await serveIssuanceGateKv(kv, SPACE, { endpoint: ENDPOINT, instanceId }).stage({
    credentialId, credentialKey, holderPrincipal, endpoint: ENDPOINT, lifecycleUid: instanceId, sourceChain: ["root"], state: "active",
    exp: Math.floor(Date.now() / 1000) + 3600, generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
    ...(credentialKey ? { iat: Math.floor(Date.now() / 1000) } : {}),
  });
  return credentialId;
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

/** The largest repair-record write this attempt made, in bytes. */
function largestRecordWrite(kv: ReturnType<typeof memKv>, instanceId: string, from: number): number {
  const key = eprepairKey(ENDPOINT, instanceId);
  return kv.writes.slice(from).filter((w) => w.key === key).reduce((m, w) => Math.max(m, new TextEncoder().encode(w.value).byteLength), 0);
}

type Step = { revokeAtBroker?: (keys: readonly { key: string; at: number; raise?: true }[]) => Promise<void> };
async function attempt(kv: KV, instanceId: string, evict: (principal: string) => Promise<boolean>, step: Step = {}) {
  const evictHolders = async (holders: readonly string[]) => {
    const verified: boolean[] = [];
    for (const h of holders) verified.push(await evict(h));
    return verified;
  };
  try {
    return { ok: true as const, report: await reconcileEndpointGate({
      kv, space: SPACE, endpoint: ENDPOINT, instanceId, probeHolder: async () => ({ state: "gone" as const, detail: "fixture: gone" }),
      evictHolders, log: () => {}, recordsKv: kv, ...step,
    }) };
  } catch (error) {
    if (error instanceof GateReconcileRefused) return { ok: false as const, condition: error.condition, message: error.message };
    return { ok: false as const, condition: "thrown", message: (error as Error).message };
  }
}

const sortedHolders = (n: number) => Array.from({ length: n }, () => principalKey(DEV_OWNER, newIdentity().id).key).sort();

console.log("T1. an oversized frozen v1 cursor leads to a new full pass with a bounded record");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  const opId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  const holders = sortedHolders(8_500);
  for (const h of holders) await stage(kv, instanceId, h);
  const token = await freeze(kv, instanceId, opId);
  // The field state: the last cursor that fit, most holders verified. It is written raw, as an older
  // release left it, because this release's own writer cannot exceed the limit to produce it.
  const all = [...holders, freezeHolder].sort();
  const stuck = { v: 1, opId, freezeToken: token, holders: all, verified: all.slice(0, 7_424) };
  await kv.put(eprepairKey(ENDPOINT, instanceId), new TextEncoder().encode(JSON.stringify(stuck)));
  const calls: string[] = [];
  const from = kv.writes.length;
  const r = await attempt(kv, instanceId, async (p) => { calls.push(p); return true; });
  const largest = largestRecordWrite(kv, instanceId, from);
  console.log(`  T1: ${r.ok ? "reopened" : `refused: ${r.message.slice(0, 200)}`}; holders asked ${calls.length} of ${all.length}; largest record write ${largest} B`);
  check("the attempt after an oversized v1 cursor reopens the gate", r.ok && gateState(kv, instanceId) === "open", r.ok ? undefined : r.message.slice(0, 300));
  check("it verifies every holder of the family in this attempt (a full pass)", new Set(calls).size === all.length, { asked: new Set(calls).size, of: all.length });
  check(`no repair-record write exceeds ${BOUNDED_RECORD_BYTES} B with ${all.length} holders`, largest <= BOUNDED_RECORD_BYTES, largest);
}

console.log("T2. a keyed record of this op refuses an attempt that composes no broker step");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  const opId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  const holder = principalKey(DEV_OWNER, newIdentity().id).key;
  await stage(kv, instanceId, holder);
  const token = await freeze(kv, instanceId, opId);
  // A record of the earlier shape, as an earlier release's attempt of this op left it.
  const v1 = { v: 1, opId, freezeToken: token, holders: [holder, freezeHolder].sort(), verified: [], userKeys: [], revokedKeys: [], verifiedKeys: [] };
  await kv.put(eprepairKey(ENDPOINT, instanceId), new TextEncoder().encode(JSON.stringify(v1)));
  const calls: string[] = [];
  const r = await attempt(kv, instanceId, async (p) => { calls.push(p); return true; });
  check("an attempt with no broker step refuses this op's keyed record, even with no keys recorded", !r.ok && r.condition === "broker-revocation-refused", r);
  check("it evicts nothing and the gate stays frozen", calls.length === 0 && gateState(kv, instanceId) === "frozen", { calls, gate: gateState(kv, instanceId) });
}

console.log("T3. an interrupted broker publication refuses and leaves the keyed requirement durable");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  const opId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  const key = newIdentity();
  await stage(kv, instanceId, principalKey(DEV_OWNER, key.id).key, key.id);
  await freeze(kv, instanceId, opId);
  let recordBeforePublication: unknown = "not read";
  const interrupted = await attempt(kv, instanceId, async () => true, {
    revokeAtBroker: async () => {
      recordBeforePublication = kv.dump(eprepairKey(ENDPOINT, instanceId))?.operation ?? "absent";
      throw new Error("fixture: the claim update was sent and never answered");
    },
  });
  check("the interrupted publication refuses and the gate stays frozen", !interrupted.ok && interrupted.condition === "broker-revocation-refused" && gateState(kv, instanceId) === "frozen", interrupted);
  check("the repair record was durable before the publication was sent", recordBeforePublication === "PUT", recordBeforePublication);
  const calls: string[] = [];
  const unkeyed = await attempt(kv, instanceId, async (p) => { calls.push(p); return true; });
  check("a following attempt with no broker step refuses, evicts nothing, and the gate stays frozen",
    !unkeyed.ok && unkeyed.condition === "broker-revocation-refused" && calls.length === 0 && gateState(kv, instanceId) === "frozen", { unkeyed, calls });
}

console.log("T4. after a partial sweep the next attempt re-verifies every holder");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  const opId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  const holders = sortedHolders(3);
  for (const h of holders) await stage(kv, instanceId, h);
  await freeze(kv, instanceId, opId);
  const all = [...holders, freezeHolder].sort();
  const partial = await attempt(kv, instanceId, async (p) => p !== all[1]);
  check("the partial sweep refuses and the gate stays frozen", !partial.ok && partial.condition === "eviction-unverified" && gateState(kv, instanceId) === "frozen", partial);
  const calls: string[] = [];
  const retry = await attempt(kv, instanceId, async (p) => { calls.push(p); return true; });
  check("the next attempt asks for every holder again, skipping none", JSON.stringify([...calls].sort()) === JSON.stringify(all), { calls, all });
  check("it reports no holder as verified before the attempt, and reopens", retry.ok && retry.report.holdersVerifiedBeforeAttempt.length === 0 && gateState(kv, instanceId) === "open",
    retry.ok ? retry.report.holdersVerifiedBeforeAttempt : retry);
}

console.log("T5. a record of a later version fails closed in this release");
{
  const kv = memKv();
  const instanceId = mintLifecycleUid();
  const opId = mintLifecycleUid();
  await provisionEndpointGateOpen(kv, { endpoint: ENDPOINT, instanceId, principal: freezeHolder });
  const holder = principalKey(DEV_OWNER, newIdentity().id).key;
  await stage(kv, instanceId, holder);
  const token = await freeze(kv, instanceId, opId);
  const later = { v: 3, opId, freezeToken: token, mode: "keyed", keyedRequired: true, inventory: { count: 2, digest: "0".repeat(64) } };
  await kv.put(eprepairKey(ENDPOINT, instanceId), new TextEncoder().encode(JSON.stringify(later)));
  const calls: string[] = [];
  const repair = await attempt(kv, instanceId, async (p) => { calls.push(p); return true; });
  check("the repair refuses a record of a version it does not know, evicts nothing, and the gate stays frozen",
    !repair.ok && calls.length === 0 && gateState(kv, instanceId) === "frozen", { repair, calls });
  let loaded: string;
  try { await loadEndpointRepairRecord(kv, ENDPOINT, instanceId); loaded = "read"; } catch (e) { loaded = (e as Error).message; }
  check("this release's reader refuses it rather than reading it as anything", loaded !== "read", loaded);
}

const EXPECTED = 13;
check(`every cell ran (${EXPECTED} before the sentinel)`, passed() + failed() === EXPECTED, { passed: passed(), failed: failed() });
console.log(`\nGATE-REPAIR BOUNDED SMOKE ${failed() === 0 ? "OK" : "FAILED"} (${passed()} passed, ${failed()} failed)`);
finish();
