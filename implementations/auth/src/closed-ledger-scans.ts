/**
 * The two closed whole-space reads of the sealed auth-ledger scanner, parsed at their consuming
 * boundary: every root row of the space, and every link journal of one permanent agent ID. Nothing
 * on a serving path calls them yet. A marker under either prefix is corruption and so is a row the
 * parsers do not take, so a caller never reports a census it did not complete.
 */
import {
  EpEnvelopeError, canonicalJson, decodeRecordJson, isLinkOperationId, parseNativeUidCustody, readRecordLeader, uidReservationKey,
  type NativeUidCustody,
} from "@cotal-ai/core";
import { parseLedgerEntries, type EnumeratedRow } from "./credential-ledger.js";
import { linkTarget, parseLinkJournal, type LinkJournal } from "./agent-link-rows.js";
import { registryScanner, registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { parseServiceNativeRoot, serviceCustodyIdentity, type ServiceNativeRoot } from "./service-custody-shapes.js";
import type { RawScanEntry } from "./ledger-scanner.js";

/** A service-native root row, read against the immutable identity its UID reservation records. */
export interface EnumeratedCustodyRow {
  key: string;
  row: ServiceNativeRoot;
  revision: number;
}

/** Every `cred.` row of the space, the agent-family roots apart from the service-native ones. */
export interface RootRows {
  roots: EnumeratedRow[];
  custody: EnumeratedCustodyRow[];
}

export interface EnumeratedLinkJournal {
  key: string;
  journal: LinkJournal;
  revision: number;
}

const refuse = (detail: string): never => {
  throw new EpEnvelopeError("failed-precondition", detail);
};

function markerFree(entry: RawScanEntry): void {
  if (entry.op === "DEL" || entry.op === "PURGE")
    refuse(`the ledger key ${entry.key} carries a ${entry.op} marker; ledger rows are revoked, never deleted; the enumeration refuses (corruption, SPEC 13.12)`);
}

function decoded(entry: RawScanEntry): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(entry.data)); } catch {
    return refuse(`the root row ${entry.key} is neither an agent-family root nor a service-native root: it does not decode as JSON`);
  }
}

const carriesCustody = (value: unknown): boolean => typeof value === "object" && value !== null && Object.hasOwn(value, "serviceCustody");

/** The lifecycle UID and credential id a `cred.<lifecycleUid>.<credentialId>` key names. */
function splitRootKey(key: string): { lifecycleUid: string; credentialId: string } {
  const [prefix, lifecycleUid, ...tail] = key.split(".");
  if (prefix !== "cred" || lifecycleUid === undefined || tail.length === 0) return refuse(`the root key ${key} is not cred.<lifecycleUid>.<credentialId>`);
  return { lifecycleUid, credentialId: tail.join(".") };
}

async function custodyOf(reg: LifecycleRegistry, lifecycleUid: string): Promise<Extract<NativeUidCustody, { kind: "service" }>> {
  const { jsm, space } = registryStores(reg);
  const reserved = await readRecordLeader(jsm, space, uidReservationKey(lifecycleUid));
  if (reserved === undefined) return refuse(`the service root of lifecycle ${lifecycleUid} has no UID reservation`);
  const custody = parseNativeUidCustody(new TextEncoder().encode(canonicalJson(reserved.value)), lifecycleUid);
  if (custody.kind !== "service" || custody.uid.native.space !== space) return refuse(`the service root of lifecycle ${lifecycleUid} is not under a service reservation of this space`);
  return custody;
}

async function custodyRow(reg: LifecycleRegistry, entry: RawScanEntry, value: unknown): Promise<EnumeratedCustodyRow> {
  const { lifecycleUid, credentialId } = splitRootKey(entry.key);
  const { uid } = await custodyOf(reg, lifecycleUid);
  const row = parseServiceNativeRoot(value, serviceCustodyIdentity(uid), credentialId);
  return { key: entry.key, row, revision: entry.seq };
}

function plainRow(entry: RawScanEntry): EnumeratedRow {
  try {
    const [parsed] = parseLedgerEntries([entry]);
    return parsed ?? refuse(`the root row ${entry.key} did not parse`);
  } catch (e) {
    return refuse(`the root row ${entry.key} is neither an agent-family root nor a service-native root: ${(e as Error).message}`);
  }
}

/**
 * Every root row, whichever lifecycle index names it. A row that carries `serviceCustody` goes to
 * `custody`, parsed as a service-native root; every other row must parse as an agent-family root.
 */
export async function enumerateRootRows(reg: LifecycleRegistry): Promise<RootRows> {
  const out: RootRows = { roots: [], custody: [] };
  for (const entry of await registryScanner(reg).scanCredentialRoots()) {
    markerFree(entry);
    const value = decoded(entry);
    if (carriesCustody(value)) out.custody.push(await custodyRow(reg, entry, value));
    else out.roots.push(plainRow(entry));
  }
  return out;
}

function textField(body: object, name: string, key: string): string {
  const value: unknown = Reflect.get(body, name);
  return typeof value === "string" ? value : refuse(`the journal ${key} has no ${name}`);
}

function parsedJournal(reg: LifecycleRegistry, agentUid: string, entry: RawScanEntry): EnumeratedLinkJournal {
  const [prefix, uid, operationId, ...rest] = entry.key.split(".");
  if (prefix !== "agentlinkjournal" || uid !== agentUid || !isLinkOperationId(operationId) || rest.length > 0)
    return refuse(`the journal key ${entry.key} is not agentlinkjournal.${agentUid}.<operationId>`);
  const body = decodeRecordJson(entry.data, entry.key);
  if (typeof body !== "object" || body === null) return refuse(`the journal ${entry.key} is not an object`);
  const { space } = registryStores(reg);
  const target = linkTarget({
    space, agentUid, operationId, owner: textField(body, "owner", entry.key), actor: textField(body, "actor", entry.key),
    lifecycleUid: textField(body, "lifecycleUid", entry.key),
  }, space);
  return { key: entry.key, journal: parseLinkJournal(body, target), revision: entry.seq };
}

/** Every link journal of one permanent ID, an earlier and a pending link included. */
export async function enumerateAgentLinkJournals(reg: LifecycleRegistry, agentUid: string): Promise<EnumeratedLinkJournal[]> {
  const entries = await registryScanner(reg).scanAgentLinkJournals(agentUid);
  return entries.map(entry => { markerFree(entry); return parsedJournal(reg, agentUid, entry); });
}
