/**
 * The cut: for a space whose plugin channels have just been switched on, it closes the connections
 * the callout admitted and recorded, so a client that reconnects is minted again. A connection made
 * with static credentials has no record and cannot be cut here.
 *
 * It waits the release window, takes its bound from the auth stream's leader, and evicts the pairs
 * recorded up to that bound. It then reads their records again and sends a second, verifying
 * eviction. It assumes a callout that read the old state answers within the authorization timeout or
 * is not admitted, and that its record is written before it answers (callout.ts:577). `cut` counts
 * the pairs verified gone, a recorded connection that had already closed included.
 *
 * There is no total deadline. It scans once for the credential rows, then once for every one of
 * those rows (revoked ones included) and once more for each that has records. Each credential with a
 * pair to cut costs two more scans. A scan waits its turn behind the space's other scans, and
 * eviction requests go one at a time.
 *
 * Two choices await a ruling, each in one place: `BROKER_CLOCK_TOLERANCE_STAND_IN_SEC` and
 * `unverifiedAfter`.
 */
import { setTimeout as wait } from "node:timers/promises";
import type { JetStreamManager } from "@nats-io/jetstream";
import { connectionRecordKey, decodeRecordJson, epAuthBucket, parseLedgerRow, type CredentialLedgerRow, type EvictionResult, type KickTarget } from "@cotal-ai/core";
import type { makeDeliveryAdminEvictor } from "./barrier-evict.js";
import type { listConnectionRecords } from "./connection-records.js";
import { assertScannerSpace, type AuthLedgerScanner, type RawScanEntry } from "./ledger-scanner.js";
import { CLOCK_TOLERANCE_SEC } from "./token.js";

/** The release window is the callout timeout plus this plus the broker clock tolerance: SPEC 15.5
 *  (SPEC.md:11015) starts its verifying scan after the response deadline plus 2 seconds plus it. */
export const RELEASE_MARGIN_SEC = 2;

/** A stand-in, pending a ruling, for the broker clock tolerance of SPEC 15.5, which no setting here
 *  carries. It is the bearer verifier's tolerance, not a value SPEC gives for the broker's clock. */
export const BROKER_CLOCK_TOLERANCE_STAND_IN_SEC = CLOCK_TOLERANCE_SEC;

/** The delivery daemon refuses a larger group (packages/core/src/endpoint-delivery-plane.ts:997).
 *  Core exports no constant for this bound. */
const EVICT_GROUP = 256;

interface PluginChannelCut {
  space: string;
  /** Reads the auth stream; its credential holds `STREAM.MSG.GET` there. */
  jsm: JetStreamManager;
  scanner: AuthLedgerScanner;
  listRecords: typeof listConnectionRecords;
  evict: ReturnType<typeof makeDeliveryAdminEvictor>;
  /** The broker's `authorization { timeout }`, in milliseconds. */
  calloutTimeoutMs: number;
  log: (line: string) => void;
}

interface Target { holder: CredentialLedgerRow; connection: KickTarget }

/**
 * Cut every recorded connection of the space. A pair is returned in `unverified` when the verifying
 * request for its group reports a kick or does not report the group gone, or when the records cannot
 * be read again. It throws when it cannot make the first read: a scanner of another space, a bad
 * timeout, a failed scan or an invalid row. It writes nothing itself, so it can be called again.
 */
export async function cutPluginChannelConnections(opts: PluginChannelCut): Promise<{ cut: number; unverified: KickTarget[] }> {
  assertScannerSpace(opts.scanner, opts.space);
  if (!Number.isSafeInteger(opts.calloutTimeoutMs) || opts.calloutTimeoutMs <= 0)
    throw new Error("plugin channel cut: calloutTimeoutMs must be a positive whole number of milliseconds");
  await wait(opts.calloutTimeoutMs + (RELEASE_MARGIN_SEC + BROKER_CLOCK_TOLERANCE_STAND_IN_SEC) * 1000);
  const bound = await authStreamBound(opts);
  const targets = await recordedTargets(opts, bound, await credentialRows(opts.scanner));
  await evictTargets(opts.evict, targets);
  const unverified = await unverifiedAfter(opts, bound, targets);
  return { cut: targets.length - unverified.length, unverified };
}

/** The verifying step: the records are read again, then each group gets a second request. That
 *  request also kicks what it finds, so a group it reports a kick for stays unverified. The reply
 *  counts kicks for the whole group and does not name the pairs. */
async function unverifiedAfter(opts: PluginChannelCut, bound: number, targets: Target[]): Promise<KickTarget[]> {
  try {
    await recordedTargets(opts, bound, holdersOf(targets));
  } catch (e) {
    opts.log(`plugin channel cut: the records could not be read again (${e instanceof Error ? e.message : String(e)}); every pair is unverified`);
    return targets.map((target) => target.connection);
  }
  return evictTargets(opts.evict, targets, (result) => result.verifiedGone && result.kicked === 0);
}

/** The highest sequence stored in the auth stream, by the leader-served `STREAM.MSG.GET` (the bucket
 *  has no Direct Get). A record written after this read is above it. */
async function authStreamBound({ jsm, space }: PluginChannelCut): Promise<number> {
  const bucket = epAuthBucket(space);
  const last = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.>` });
  return last?.seq ?? 0;
}

/** Every `cred.` row of the space, revoked ones included: a revocation closes no connection. */
async function credentialRows(scanner: AuthLedgerScanner): Promise<CredentialLedgerRow[]> {
  const rows: CredentialLedgerRow[] = [];
  for (const entry of await scanner.scanCredentialRoots()) {
    const expired = entry.markerReason === "MaxAge" && entry.data.length === 0;
    if (entry.op !== undefined || (entry.markerReason !== undefined && !expired))
      throw new Error(`plugin channel cut: invalid credential row ${entry.key} carries the marker ${entry.op ?? entry.markerReason}`);
    if (!expired) rows.push(credentialRow(entry));
  }
  return rows;
}

/** A service root also carries `serviceCustody`, which the ledger row parser does not take. */
function credentialRow(entry: RawScanEntry): CredentialLedgerRow {
  const value = decodeRecordJson(entry.data, entry.key) as Record<string, unknown> | null;
  if (value) delete value.serviceCustody;
  return parseLedgerRow(new TextEncoder().encode(JSON.stringify(value)), entry.key);
}

/** The pairs recorded at or below `bound` under `holders`. The lister names the pairs and the scanner
 *  gives each record's sequence, which the lister does not return. */
async function recordedTargets(opts: PluginChannelCut, bound: number, holders: CredentialLedgerRow[]): Promise<Target[]> {
  const targets: Target[] = [];
  for (const holder of holders) {
    const { lifecycleUid, credentialId } = holder;
    const listed = await opts.listRecords(opts.scanner, lifecycleUid, credentialId, opts.space);
    if (listed.length === 0) continue;
    const sequences = new Map((await opts.scanner.scanConnectionRecords(lifecycleUid, credentialId)).map((e) => [e.key, e.seq]));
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

/** One targeted eviction per principal and group, in turn. Returns the pairs of every group whose
 *  reply `gone` does not accept. */
async function evictTargets(evict: PluginChannelCut["evict"], targets: Target[], gone = (result: EvictionResult) => result.verifiedGone): Promise<KickTarget[]> {
  const byPrincipal = new Map<string, KickTarget[]>();
  for (const { holder, connection } of targets) {
    const held = byPrincipal.get(holder.holderPrincipal);
    if (held) held.push(connection);
    else byPrincipal.set(holder.holderPrincipal, [connection]);
  }
  const unverified: KickTarget[] = [];
  for (const [principal, connections] of byPrincipal) {
    for (let i = 0; i < connections.length; i += EVICT_GROUP) {
      const group = connections.slice(i, i + EVICT_GROUP);
      if (!gone(await evict(principal, group))) unverified.push(...group);
    }
  }
  return unverified;
}
