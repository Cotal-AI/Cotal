/**
 * The two closed whole-space reads of the sealed auth-ledger scanner, parsed at their consuming
 * boundary: every credential row of the space, and every link journal of one permanent agent ID.
 * Nothing on a serving path calls them yet. A marker under either prefix is corruption, apart from
 * the empty marker a per-key expiry leaves under `cred.`, and so is a row the parsers do not take,
 * so a caller never reports a census it did not complete.
 */
import {
  EpEnvelopeError, assertLifecycleToken, canonicalJson, credRowKey, decodeRecordJson, isLinkOperationId, parseNativeUidCustody, parseSourceMember,
  readRecordLeader, uidReservationKey, type NativeUidCustody,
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

/**
 * Every live `cred.` row of the space, sorted by the UID reservation that names its lifecycle. A
 * service reservation yields a `custody` row. An ordinary reservation yields a `roots` row when the
 * lineage is exactly `["root"]`, and a `descendants` row when it is a duplicate-free handle chain or
 * one session. Any other lineage refuses.
 */
export interface RootRows {
  roots: EnumeratedRow[];
  descendants: EnumeratedRow[];
  custody: EnumeratedCustodyRow[];
}

export interface EnumeratedLinkJournal {
  key: string;
  journal: LinkJournal;
  revision: number;
}

type ServiceCustody = Extract<NativeUidCustody, { kind: "service" }>;

const refuse = (detail: string): never => {
  throw new EpEnvelopeError("failed-precondition", detail);
};

/** Runs a pure parse step; whatever it throws other than a `failed-precondition` becomes one naming `what`. */
function parsing<T>(what: string, step: () => T): T {
  try { return step(); } catch (e) {
    if (e instanceof EpEnvelopeError && e.code === "failed-precondition") throw e;
    return refuse(`${what}: ${(e as Error).message}`);
  }
}

/**
 * False for the empty marker a per-key expiry leaves, when the prefix can carry one. Every other
 * message that carries a `KV-Operation` or a `Nats-Marker-Reason` header refuses.
 */
function live(entry: RawScanEntry, expirable: boolean): boolean {
  if (entry.op !== undefined)
    return refuse(`the ledger key ${entry.key} carries a ${entry.op} marker; ledger rows are revoked, never deleted; the enumeration refuses (corruption, SPEC 13.12)`);
  if (entry.markerReason === undefined) return true;
  if (expirable && entry.markerReason === "MaxAge" && entry.data.length === 0) return false;
  return refuse(`the ledger key ${entry.key} carries the marker reason ${JSON.stringify(entry.markerReason)} on a row the enumeration reads as live; it refuses (corruption, SPEC 13.12)`);
}

function decoded(entry: RawScanEntry): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(entry.data)); } catch {
    return refuse(`the root row ${entry.key} is neither an agent-family root nor a service-native root: it does not decode as JSON`);
  }
}

const carriesCustody = (value: unknown): boolean => typeof value === "object" && value !== null && Object.hasOwn(value, "serviceCustody");

interface RootKey { lifecycleUid: string; credentialId: string }

/** The lifecycle UID and credential id a `cred.<lifecycleUid>.<credentialId>` key names. */
function splitRootKey(key: string): RootKey {
  const [prefix, lifecycleUid, ...tail] = key.split(".");
  if (prefix !== "cred" || lifecycleUid === undefined || tail.length === 0) return refuse(`the root key ${key} is not cred.<lifecycleUid>.<credentialId>`);
  return { lifecycleUid: parsing(`the root key ${key}`, () => assertLifecycleToken(lifecycleUid)), credentialId: tail.join(".") };
}

async function readReserved(reg: LifecycleRegistry, uidKey: string): Promise<{ value: unknown } | undefined> {
  const { jsm, space } = registryStores(reg);
  try { return await readRecordLeader(jsm, space, uidKey); } catch (e) {
    if (e instanceof EpEnvelopeError) return refuse(`the reservation ${uidKey} cannot be read: ${e.message}`);
    throw e;
  }
}

/** Reads each UID reservation once per enumeration; a reservation is immutable. */
function reservationReader(reg: LifecycleRegistry): (lifecycleUid: string, key: string) => Promise<NativeUidCustody> {
  const seen = new Map<string, NativeUidCustody>();
  return async (lifecycleUid, key) => {
    const known = seen.get(lifecycleUid);
    if (known !== undefined) return known;
    const uidKey = uidReservationKey(lifecycleUid);
    const reserved = await readReserved(reg, uidKey);
    if (reserved === undefined) return refuse(`the root row ${key} has no UID reservation for lifecycle ${lifecycleUid}`);
    const custody = parsing(`the reservation ${uidKey}`, () => parseNativeUidCustody(new TextEncoder().encode(canonicalJson(reserved.value)), lifecycleUid));
    seen.set(lifecycleUid, custody);
    return custody;
  };
}

function custodyRow(reg: LifecycleRegistry, entry: RawScanEntry, value: unknown, custody: ServiceCustody, named: RootKey): EnumeratedCustodyRow {
  const { lifecycleUid, credentialId } = named;
  if (custody.uid.native.space !== registryStores(reg).space) return refuse(`the service root of lifecycle ${lifecycleUid} is not under a service reservation of this space`);
  if (!carriesCustody(value)) return refuse(`the row ${entry.key} is under the service reservation of lifecycle ${lifecycleUid} and carries no serviceCustody marker`);
  const row = parsing(`the service root ${entry.key}`, () => {
    if (credRowKey(lifecycleUid, assertLifecycleToken(credentialId, "credentialId")) !== entry.key)
      return refuse(`the service root ${entry.key} does not rebuild its key from its lifecycle token ${credentialId}`);
    return parseServiceNativeRoot(value, serviceCustodyIdentity(custody.uid), credentialId);
  });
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
 * The lineage shapes SPEC 13.1 allows: exactly `["root"]`, a duplicate-free chain of handles alone, or
 * one session. The row parser checks each member and not the shape, so every other mix refuses here.
 */
function lineageOf(key: string, chain: string[]): "root" | "descendant" {
  const kinds = chain.map(member => parseSourceMember(member).kind);
  if (kinds.length === 1 && kinds[0] === "root") return "root";
  const handles = kinds.every(kind => kind === "handle") && new Set(chain).size === chain.length;
  if (handles || (kinds.length === 1 && kinds[0] === "session")) return "descendant";
  return refuse(`the root row ${key} carries the sourceChain ${JSON.stringify(chain)}, which is none of ["root"], a duplicate-free handle chain or ["session.<sessionId>"] (SPEC 13.1)`);
}

/** Files one live row under the kind its UID reservation fixes. */
async function sortRow(reg: LifecycleRegistry, entry: RawScanEntry, reservationOf: ReturnType<typeof reservationReader>, out: RootRows): Promise<void> {
  const value = decoded(entry);
  const named = splitRootKey(entry.key), { lifecycleUid } = named;
  const custody = await reservationOf(lifecycleUid, entry.key);
  if (custody.kind === "service") {
    out.custody.push(custodyRow(reg, entry, value, custody, named));
    return;
  }
  if (carriesCustody(value)) return refuse(`the row ${entry.key} carries serviceCustody but lifecycle ${lifecycleUid} has no service reservation`);
  const parsed = plainRow(entry);
  (lineageOf(entry.key, parsed.row.sourceChain) === "root" ? out.roots : out.descendants).push(parsed);
}

/** Every live credential row of the space, whichever lifecycle index does or does not name it. */
export async function enumerateRootRows(reg: LifecycleRegistry): Promise<RootRows> {
  const out: RootRows = { roots: [], descendants: [], custody: [] };
  const reservationOf = reservationReader(reg);
  for (const entry of await registryScanner(reg).scanCredentialRoots()) {
    if (live(entry, true)) await sortRow(reg, entry, reservationOf, out);
  }
  return out;
}

function textField(body: object, name: string, key: string): string {
  const value: unknown = Reflect.get(body, name);
  return typeof value === "string" ? value : refuse(`the journal ${key} has no ${name}`);
}

function parsedJournal(reg: LifecycleRegistry, agentUid: string, entry: RawScanEntry): EnumeratedLinkJournal {
  return parsing(`the journal ${entry.key}`, () => {
    const [prefix, uid, operationId, ...rest] = entry.key.split(".");
    if (prefix !== "agentlinkjournal" || uid !== agentUid || !isLinkOperationId(operationId) || rest.length > 0)
      return refuse(`the journal key ${entry.key} is not agentlinkjournal.${agentUid}.<operationId>`);
    const body = decodeRecordJson(entry.data, entry.key, true);
    if (typeof body !== "object" || body === null) return refuse(`the journal ${entry.key} is not an object`);
    const { space } = registryStores(reg);
    const target = linkTarget({
      space, agentUid, operationId, owner: textField(body, "owner", entry.key), actor: textField(body, "actor", entry.key),
      lifecycleUid: textField(body, "lifecycleUid", entry.key),
    }, space);
    return { key: entry.key, journal: parseLinkJournal(body, target), revision: entry.seq };
  });
}

/** Every link journal of one permanent ID, an earlier and a pending link included. */
export async function enumerateAgentLinkJournals(reg: LifecycleRegistry, agentUid: string): Promise<EnumeratedLinkJournal[]> {
  const entries = await registryScanner(reg).scanAgentLinkJournals(agentUid);
  return entries.map(entry => { live(entry, false); return parsedJournal(reg, agentUid, entry); });
}
