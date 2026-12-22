/**
 * The cut: for a space whose plugin channels have just been switched on, it closes the connections
 * the callout admitted and recorded, so a client that reconnects is minted again. A connection made
 * with static credentials has no record and cannot be cut here.
 *
 * It waits the release window, takes its bound from the auth stream's leader, and evicts the pairs
 * recorded up to that bound. It then reads their records again and sends a second, verifying
 * eviction. It is one pass: the caller repeats it until a pass finds none live, which is an empty
 * `unverified`. `cut` counts the pairs verified gone, a recorded connection that had already closed
 * included.
 *
 * It assumes a callout that read the old state answers within the authorization timeout or is not
 * admitted, and that its record is written before it answers (callout.ts:577). SPEC 15.5
 * (SPEC.md:11019-11020) bounds that response with an `exp`, which the shipped callout does not sign
 * (callout.ts:382). Until it does, the bound rests on the broker's `auth_timeout`, so pass a
 * response deadline no shorter than that.
 *
 * There is no total deadline. It scans once for the credential rows, reading the UID reservation of
 * each lifecycle among them, then scans once for every one of those rows (revoked ones included) and
 * once more for each that has records. Each credential with a pair to cut costs two more scans. A
 * scan waits its turn behind the space's other scans, and eviction requests go one at a time.
 */
import { setTimeout as wait } from "node:timers/promises";
import { connectionRecordKey, epAuthBucket, type CredentialLedgerRow, type EvictionResult, type KickTarget } from "@cotal-ai/core";
import type { makeDeliveryAdminEvictor } from "./barrier-evict.js";
import { enumerateRootRows } from "./closed-ledger-scans.js";
import type { listConnectionRecords } from "./connection-records.js";
import { registryScanner, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { assertScannerSpace } from "./ledger-scanner.js";

/** SPEC 15.5 (SPEC.md:11015) starts a verifying scan no earlier than the response deadline plus
 *  2 seconds plus the broker clock tolerance. These are the 2 seconds. */
const SPEC_MARGIN_MS = 2_000;

/** The longest delay a Node timer takes. A longer one fires after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The delivery daemon refuses a larger group (packages/core/src/endpoint-delivery-plane.ts:993).
 *  Core exports no constant for this bound. */
const EVICT_GROUP = 256;

interface PluginChannelCut {
  space: string;
  /** The space's registry, opened with a sealed scanner. Its credential holds `STREAM.MSG.GET` on the
   *  auth and records streams. */
  registry: LifecycleRegistry;
  listRecords: typeof listConnectionRecords;
  evict: ReturnType<typeof makeDeliveryAdminEvictor>;
  /** SPEC 15.5's response deadline, the callout's own, in milliseconds. */
  responseDeadlineMs: number;
  /** SPEC 15.5's broker clock tolerance: how far the callout's clock and a broker's can differ. */
  brokerClockToleranceMs: number;
  log: (line: string) => void;
  /** Waits out the release window. Absent: a Node timer. */
  sleep?: (ms: number) => Promise<unknown>;
}

interface Target { holder: CredentialLedgerRow; connection: KickTarget }

/** The pairs of one eviction request. */
interface Group { principal: string; connections: KickTarget[] }

/** A group not verified gone. `reply` answers the verifying request and is absent when none was sent. */
interface Unverified extends Group { reply?: EvictionResult }

/**
 * Cut every recorded connection of the space. A group is returned in `unverified`, with the verifying
 * request's reply, when that reply reports a kick or does not report the group gone. Every group is
 * returned without a reply when the records cannot be read again. It throws for a registry of another
 * space or without a scanner, a timing value it cannot wait on, or a failed first read or invalid row.
 * It writes nothing itself, so it can be called again.
 */
export async function cutPluginChannelConnections(opts: PluginChannelCut): Promise<{ cut: number; unverified: Unverified[] }> {
  assertScannerSpace(registryScanner(opts.registry), opts.space);
  const windowMs = releaseWindowMs(opts);
  await (opts.sleep ? opts.sleep(windowMs) : wait(windowMs));
  const bound = await authStreamBound(opts);
  const targets = await recordedTargets(opts, bound, await credentialRows(opts.registry));
  const groups = groupsOf(targets);
  await requestEach(opts.evict, groups);
  const unverified = await unverifiedAfter(opts, bound, targets, groups);
  return { cut: targets.length - unverified.reduce((n, group) => n + group.connections.length, 0), unverified };
}

/** Both timing values are required and have no default. The response deadline bounds how late a
 *  response the callout signs is accepted (SPEC.md:11018-11020), so it is more than zero. The clock
 *  tolerance bounds the difference between two clocks (SPEC.md:11025-11027), which can be zero. */
function releaseWindowMs({ responseDeadlineMs, brokerClockToleranceMs }: PluginChannelCut): number {
  if (!Number.isFinite(responseDeadlineMs) || responseDeadlineMs <= 0)
    throw new Error(`plugin channel cut: responseDeadlineMs must be a positive finite number of milliseconds, got ${String(responseDeadlineMs)}`);
  if (!Number.isFinite(brokerClockToleranceMs) || brokerClockToleranceMs < 0)
    throw new Error(`plugin channel cut: brokerClockToleranceMs must be a finite number of milliseconds, zero or more, got ${String(brokerClockToleranceMs)}`);
  const total = responseDeadlineMs + SPEC_MARGIN_MS + brokerClockToleranceMs;
  if (total > MAX_TIMER_MS)
    throw new Error(`plugin channel cut: responseDeadlineMs and brokerClockToleranceMs make a release window of ${total} ms, longer than a timer can wait`);
  return total;
}

/** The verifying step: the records are read again, then each group gets a second request. That
 *  request also kicks what it finds, so a group it reports a kick for stays unverified. The reply
 *  counts kicks for the whole group and does not name the pairs. */
async function unverifiedAfter(opts: PluginChannelCut, bound: number, targets: Target[], groups: Group[]): Promise<Unverified[]> {
  try {
    await recordedTargets(opts, bound, holdersOf(targets));
  } catch (e) {
    opts.log(`plugin channel cut: the records could not be read again (${e instanceof Error ? e.message : String(e)}); every pair is unverified`);
    return groups;
  }
  const answered = await requestEach(opts.evict, groups);
  return answered.filter(({ reply }) => !reply.verifiedGone || reply.kicked > 0);
}

/** The highest sequence stored in the auth stream, by the leader-served `STREAM.MSG.GET` (the bucket
 *  has no Direct Get). A record written after this read is above it. */
async function authStreamBound({ registry }: PluginChannelCut): Promise<number> {
  const { jsm, space } = registryStores(registry);
  const bucket = epAuthBucket(space);
  const last = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.>` });
  return last?.seq ?? 0;
}

/** Every live `cred.` row of the space, revoked ones included: a revocation closes no connection. All
 *  three kinds the closed enumeration returns are taken (roots, descendants and service custody
 *  roots), because a record is keyed by whatever lifecycle and credential id the admitted bearer
 *  carries (connection-records.ts:24-27), so a kind left out could leave a connection open. The read
 *  throws on a row it cannot place, such as one with no UID reservation, a custody mark on an ordinary
 *  lifecycle or a service root of another space, and then nothing is cut. */
async function credentialRows(registry: LifecycleRegistry): Promise<CredentialLedgerRow[]> {
  const { roots, descendants, custody } = await enumerateRootRows(registry);
  return [...roots, ...descendants, ...custody].map(({ row }) => row);
}

/** The pairs recorded at or below `bound` under `holders`. The lister names the pairs and the scanner
 *  gives each record's sequence, which the lister does not return. */
async function recordedTargets(opts: PluginChannelCut, bound: number, holders: CredentialLedgerRow[]): Promise<Target[]> {
  const targets: Target[] = [], scanner = registryScanner(opts.registry);
  for (const holder of holders) {
    const { lifecycleUid, credentialId } = holder;
    const listed = await opts.listRecords(scanner, lifecycleUid, credentialId, opts.space);
    if (listed.length === 0) continue;
    const sequences = new Map((await scanner.scanConnectionRecords(lifecycleUid, credentialId)).map((e) => [e.key, e.seq]));
    for (const connection of listed) {
      const seq = sequences.get(connectionRecordKey(lifecycleUid, credentialId, connection.serverId, connection.cid));
      if (seq !== undefined && seq <= bound) targets.push({ holder, connection });
    }
  }
  return targets;
}

/** Each credential that has a target, once. */
function holdersOf(targets: Target[]): CredentialLedgerRow[] {
  return [...new Set(targets.map((target) => target.holder))];
}

/** One group per principal, split at the daemon's bound. */
function groupsOf(targets: Target[]): Group[] {
  const byPrincipal = new Map<string, KickTarget[]>();
  for (const { holder, connection } of targets) {
    const held = byPrincipal.get(holder.holderPrincipal);
    if (held) held.push(connection);
    else byPrincipal.set(holder.holderPrincipal, [connection]);
  }
  return [...byPrincipal].flatMap(([principal, connections]) =>
    Array.from({ length: Math.ceil(connections.length / EVICT_GROUP) }, (_, i) =>
      ({ principal, connections: connections.slice(i * EVICT_GROUP, (i + 1) * EVICT_GROUP) })));
}

/** One targeted eviction per group, in turn. */
async function requestEach(evict: PluginChannelCut["evict"], groups: Group[]): Promise<Array<Group & { reply: EvictionResult }>> {
  const answered: Array<Group & { reply: EvictionResult }> = [];
  for (const group of groups) answered.push({ ...group, reply: await evict(group.principal, group.connections) });
  return answered;
}
