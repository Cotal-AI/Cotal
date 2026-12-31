import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EpEnvelopeError, EVENT_CHANNEL_PREFIX, assertIssuedSpace, assertLifecycleToken, canonicalJson, capabilityWithin, classifyChannel,
  isConcreteChannel, isDerivedOwner, mkSecretDir, writeSecretFileAtomic,
} from "@cotal-ai/core";
import { ledgerRowFilename } from "./actor-row-filename.js";

export interface LiveRightsTarget {
  space: string;
  owner: string;
  actor: string;
  lifecycleUid: string;
}

export type LiveChannelRight = { kind: "channel"; action: "read" | "post"; channel: string };
export type LiveCapability = "artifacts" | "artifacts-read" | "spawn" | "run";
export type LiveRight = LiveChannelRight | { kind: "capability"; capability: LiveCapability };
const capabilities: readonly LiveCapability[] = ["artifacts", "artifacts-read", "spawn", "run"];

export interface LiveRightsAsk {
  id: string;
  requested: LiveRight[];
  askedAt: number;
  expiresAt: number;
  reason?: string;
  revision: number;
  decision?: { approver: string; at: number; revision: number; approved: LiveRight[] };
}

type LiveRightsRow = {
  id: string;
  approver: string;
  revision: number;
  grantedAt: number;
  approverActor: string;
  approverLifecycleUid: string;
  rights: LiveRight[];
};

export type LiveRightsGrant = LiveRightsRow & (
  | { effect: "grant"; askId?: string; expiresAt: number }
  | { effect: "restriction"; askId?: never; expiresAt?: never }
);

export interface LiveRightsReceipt {
  id: string;
  request: string;
  approver: string;
  revision: number;
  at: number;
  grantId?: string;
}

export interface LiveRightsLedger extends LiveRightsTarget {
  v: 1;
  baseOccurrence: string;
  revision: number;
  asks: LiveRightsAsk[];
  grants: LiveRightsGrant[];
  receipts: LiveRightsReceipt[];
  /** Latest revision that ended a concrete channel right. */
  cutRevisions?: Record<string, number>;
}

export const validLiveId = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
export const validLiveRevision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const liveRightKey = (right: LiveRight): string => canonicalJson(right);

export function grantCovers(grant: Pick<LiveRightsGrant, "rights">, right: LiveRight): boolean {
  return grant.rights.some(held => held.kind === "capability" && right.kind === "capability"
    ? capabilityWithin([held.capability], right.capability) : liveRightKey(held) === liveRightKey(right));
}

function closed(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

export function normalizeLiveRights(value: unknown, allowEmpty = false): LiveRight[] {
  if (!Array.isArray(value) || value.length > 2 || (!allowEmpty && value.length === 0))
    throw new EpEnvelopeError("bad-request", "Name one supported capability or the rights for one concrete channel.");
  const rights = value.map((entry: unknown): LiveRight => {
    if (closed(entry, ["kind", "capability"]) && entry.kind === "capability" && capabilities.includes(entry.capability as LiveCapability))
      return { kind: "capability", capability: entry.capability as LiveCapability };
    if (!closed(entry, ["kind", "action", "channel"]) || entry.kind !== "channel" ||
        (entry.action !== "read" && entry.action !== "post") || typeof entry.channel !== "string")
      throw new EpEnvelopeError("bad-request", "The requested live right is unsupported.");
    let ordinary: boolean;
    try { ordinary = classifyChannel(entry.channel).kind === "chat" && isConcreteChannel(entry.channel) && !entry.channel.startsWith(EVENT_CHANNEL_PREFIX); }
    catch { ordinary = false; }
    if (!ordinary) throw new EpEnvelopeError("bad-request", "A live right requires a concrete ordinary channel.");
    return { kind: "channel", action: entry.action, channel: entry.channel };
  });
  if ((rights.length === 2 && (rights[0]?.kind !== "channel" || rights[1]?.kind !== "channel" || rights[0].channel !== rights[1].channel)) ||
      new Set(rights.map(liveRightKey)).size !== rights.length)
    throw new EpEnvelopeError("bad-request", "A live change must name distinct rights for a single channel.");
  return rights.sort((first, second) => liveRightKey(first).localeCompare(liveRightKey(second)));
}

export function assertLiveRightsTarget(target: LiveRightsTarget): void {
  assertIssuedSpace(target.space);
  ledgerRowFilename(target.owner, target.actor);
  assertLifecycleToken(target.lifecycleUid);
}

function ledgerPath(dir: string, target: Omit<LiveRightsTarget, "space">): string {
  return join(dir, "live-rights", `${target.lifecycleUid}.${ledgerRowFilename(target.owner, target.actor)}`);
}

function normal(value: unknown, allowEmpty = false): boolean {
  return canonicalJson(value) === canonicalJson(normalizeLiveRights(value, allowEmpty));
}

function validAsk(ask: unknown): ask is LiveRightsAsk {
  if (!closed(ask, ["id", "requested", "askedAt", "expiresAt", "revision"], ["decision", "reason"]) ||
      !validLiveId(ask.id) || !validLiveRevision(ask.askedAt) || !validLiveRevision(ask.expiresAt) ||
      (ask.reason !== undefined && !validLiveRightsReason(ask.reason)) || ask.expiresAt <= ask.askedAt ||
      !validLiveRevision(ask.revision) || !normal(ask.requested)) return false;
  const decision = ask.decision;
  return decision === undefined || (closed(decision, ["approver", "at", "revision", "approved"]) &&
    typeof decision.approver === "string" && isDerivedOwner(decision.approver) && validLiveRevision(decision.at) && decision.at >= ask.askedAt && decision.at < ask.expiresAt &&
    validLiveRevision(decision.revision) && decision.revision > ask.revision && normal(decision.approved, true) &&
    (decision.approved as LiveRight[]).every(right => grantCovers({ rights: ask.requested as LiveRight[] }, right)));
}

export function validLiveRightsReason(reason: unknown): reason is string {
  return typeof reason === "string" && reason.trim() === reason && reason.length > 0 && reason.length <= 1_000 &&
    !/[\x00-\x1f\x7f]/.test(reason);
}

function validGrant(grant: unknown): grant is LiveRightsGrant {
  if (!closed(grant, ["id", "effect", "approver", "approverActor", "approverLifecycleUid", "revision", "grantedAt", "rights"], ["askId", "expiresAt"]) ||
      !validLiveId(grant.id) || (grant.askId !== undefined && !validLiveId(grant.askId)) ||
      (grant.effect !== "grant" && (grant.effect !== "restriction" || grant.askId !== undefined)) ||
      typeof grant.approver !== "string" || !isDerivedOwner(grant.approver) || typeof grant.approverActor !== "string" || typeof grant.approverLifecycleUid !== "string" ||
      !validLiveRevision(grant.revision) || !validLiveRevision(grant.grantedAt) ||
      (grant.effect === "grant" && (!validLiveRevision(grant.expiresAt) || grant.expiresAt <= grant.grantedAt)) ||
      (grant.effect === "restriction" && grant.expiresAt !== undefined && (!validLiveRevision(grant.expiresAt) || grant.expiresAt <= grant.grantedAt)) ||
      !normal(grant.rights, true)) return false;
  ledgerRowFilename(grant.approver, grant.approverActor);
  assertLifecycleToken(grant.approverLifecycleUid);
  return true;
}

function validReceipt(receipt: unknown): receipt is LiveRightsReceipt {
  return closed(receipt, ["id", "request", "approver", "revision", "at"], ["grantId"]) &&
    validLiveId(receipt.id) && typeof receipt.request === "string" && typeof receipt.approver === "string" && isDerivedOwner(receipt.approver) &&
    validLiveRevision(receipt.revision) && validLiveRevision(receipt.at) && (receipt.grantId === undefined || validLiveId(receipt.grantId));
}

function validRows<T extends { id: string; revision: number }>(list: unknown, valid: (row: unknown) => row is T, revision: number): list is T[] {
  return Array.isArray(list) && list.every(row => valid(row) && row.revision > 0 && row.revision <= revision) &&
    new Set(list.map(row => row.id)).size === list.length;
}

type StoredTarget = Omit<LiveRightsTarget, "space"> & { space?: string };

function readLedger(value: unknown, target: StoredTarget, baseOccurrence: string): LiveRightsLedger {
  if (!closed(value, ["v", "space", "owner", "actor", "lifecycleUid", "baseOccurrence", "revision", "asks", "grants", "receipts"], ["cutRevisions"]) ||
      value.v !== 1 || typeof value.space !== "string" || (target.space !== undefined && value.space !== target.space) ||
      value.owner !== target.owner || value.actor !== target.actor || value.lifecycleUid !== target.lifecycleUid ||
      value.baseOccurrence !== baseOccurrence ||
      !validLiveRevision(value.revision) || !validRows(value.asks, validAsk, value.revision) ||
      !validRows(value.grants, validGrant, value.revision) || !validRows(value.receipts, validReceipt, value.revision) ||
      value.asks.some(ask => ask.decision && ask.decision.revision > (value.revision as number)))
    throw new Error("The live rights ledger does not match its version or lifecycle.");
  const ledger = value as unknown as LiveRightsLedger;
  assertIssuedSpace(ledger.space);
  if (ledger.cutRevisions !== undefined && (!ledger.cutRevisions || typeof ledger.cutRevisions !== "object" || Array.isArray(ledger.cutRevisions) ||
      !Object.entries(ledger.cutRevisions).every(([key, revision]) => {
        const [right] = normalizeLiveRights([JSON.parse(key)]);
        return right?.kind === "channel" && liveRightKey(right) === key && validLiveRevision(revision) && revision > 0 && revision <= ledger.revision;
      }))) throw new Error("The live rights ledger has invalid channel cut revisions.");
  for (const grant of ledger.grants) if (grant.effect === "restriction") delete grant.expiresAt;
  const asks = new Map(ledger.asks.map(ask => [ask.id, ask]));
  const grants = new Map(ledger.grants.map(grant => [grant.id, grant]));
  const decided = new Set<string>();
  for (const grant of ledger.grants) {
    if (grant.askId === undefined) continue;
    const decision = asks.get(grant.askId)?.decision;
    if (decided.has(grant.askId) || !decision?.approved.length || decision.approver !== grant.approver || decision.revision > grant.revision ||
        grant.grantedAt !== decision.at || grant.rights.some(right => !grantCovers({ rights: decision.approved }, right)))
      throw new Error("The live rights grant does not match its recorded approval.");
    decided.add(grant.askId);
  }
  if (ledger.asks.some(ask => ask.decision?.approved.length && !decided.has(ask.id)))
    throw new Error("The live rights ledger has an approval without its grant.");
  if (ledger.receipts.some(receipt => receipt.grantId !== undefined && !grants.has(receipt.grantId)))
    throw new Error("The live rights ledger has a receipt without its grant.");
  return ledger;
}

function liveDirectory(dir: string): string {
  const path = join(dir, "live-rights");
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new Error("The live rights ledger must be a real directory.");
  return path;
}

export function hasLiveRightsLedger(dir: string, target: StoredTarget): boolean {
  liveDirectory(dir);
  return lstatSync(ledgerPath(dir, target), { throwIfNoEntry: false }) !== undefined;
}

export function readLiveRightsLedger(dir: string, target: LiveRightsTarget, baseOccurrence: string): LiveRightsLedger;
export function readLiveRightsLedger(dir: string, target: StoredTarget, baseOccurrence: string): LiveRightsLedger | undefined;
export function readLiveRightsLedger(dir: string, target: StoredTarget, baseOccurrence: string): LiveRightsLedger | undefined {
  liveDirectory(dir);
  const path = ledgerPath(dir, target);
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (target.space === undefined) return undefined;
    return { v: 1, space: target.space, owner: target.owner, actor: target.actor, lifecycleUid: target.lifecycleUid,
      baseOccurrence, revision: 0, asks: [], grants: [], receipts: [] };
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error("The live rights ledger must be a regular file.");
    return readLedger(JSON.parse(readFileSync(fd, "utf8")), target, baseOccurrence);
  } catch (error) {
    throw new Error("The live rights ledger could not be read.", { cause: error });
  } finally { closeSync(fd); }
}

export function writeLiveRightsLedger(dir: string, ledger: LiveRightsLedger): void {
  mkSecretDir(liveDirectory(dir));
  writeSecretFileAtomic(ledgerPath(dir, ledger), JSON.stringify(ledger));
}
