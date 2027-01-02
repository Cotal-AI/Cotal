import {
  AUTH_ENDPOINT, BASELINE_DELIVERY_ENDPOINT, BASELINE_LIFECYCLE_ENDPOINT, EpEnvelopeError,
  assertDerivedOwnerToken, contractDigest, createRowByteIdempotent, endpointToken, isAccountNkey,
  isContractDigest, spacePrefix, type ServiceNameAuthority,
} from "@cotal-ai/core";
import { registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";
import { parseServiceHostRequest, type ServiceHostRequest, type ServiceNameBindingRef, type ServiceNameView } from "./service-host-contract.js";

export interface NameContext { accountPublicKey: string; space: string }
interface NameRow extends NameContext {
  v: 1;
  kind: "service-name";
  endpoint: string;
  owner: string;
  claimReference: string;
  requestId: string;
  requestDigest: string;
}
export type NameRelease = { requester: string; requestId: string; requestDigest: string; at: number; membership: number };
export type StoredServiceName = NameRow | (NameRow & { state: "releasing" | "released"; release: NameRelease });
export type RestoredServiceNameEvidence = (name: {
  accountPublicKey: string; space: string; endpoint: string; owner: string; binding: ServiceNameBindingRef;
}) => Promise<{ ownerActive: boolean; released: boolean; endedMembership?: number }>;
const restoreReaders = new WeakMap<LifecycleRegistry, RestoredServiceNameEvidence>();

/** Restore readers are installed before the registry is exposed. A normal registry has no restore overlay. */
export function attachRestoredServiceNameEvidence(reg: LifecycleRegistry, evidence: RestoredServiceNameEvidence): void {
  if (restoreReaders.get(reg) === evidence) return;
  if (restoreReaders.has(reg)) throw new EpEnvelopeError("failed-precondition", "restored service name evidence is already attached");
  restoreReaders.set(reg, evidence);
}

export function attachRestoreNameReader(reg: LifecycleRegistry, restoring: boolean, release?: { releaseSupported: false } |
  { releaseSupported: true; restoredNames?: RestoredServiceNameEvidence }): LifecycleRegistry {
  if (restoring && release?.releaseSupported === true && release.restoredNames) attachRestoredServiceNameEvidence(reg, release.restoredNames);
  return reg;
}
const reserved = new Set([AUTH_ENDPOINT, BASELINE_DELIVERY_ENDPOINT, BASELINE_LIFECYCLE_ENDPOINT]);
const decoder = new TextDecoder("utf-8", { fatal: true });
/** The auth-store key of one application-service name binding. Native control endpoints refuse. */
export function serviceNameKey(endpoint: string): string {
  const token = endpointToken(endpoint);
  if (reserved.has(endpoint)) throw new EpEnvelopeError("permission-denied", "native control endpoint names cannot be service bindings");
  return `servicename.${token}`;
}
export const serviceNameScopeKey = (endpoint: string): string => `servicenamescope.${serviceNameKey(endpoint).slice("servicename.".length)}`;
function context(reg: LifecycleRegistry, expected: NameContext): NameContext {
  const stores = registryStores(reg);
  if (typeof expected.accountPublicKey !== "string" || !isAccountNkey(expected.accountPublicKey)
    || typeof expected.space !== "string" || stores.space !== expected.space)
    throw new EpEnvelopeError("permission-denied", "service name context does not bind this native registry");
  spacePrefix(expected.space);
  return { accountPublicKey: expected.accountPublicKey, space: expected.space };
}
export function parseServiceNameRow(raw: unknown): StoredServiceName {
  const fields = ["v", "kind", "accountPublicKey", "space", "endpoint", "owner", "claimReference", "requestId", "requestDigest"];
  if (raw && typeof raw === "object" && Object.hasOwn(raw, "state")) fields.push("state", "release");
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || fields.some((k) => !Object.hasOwn(raw, k))
    || Object.keys(raw).some((k) => !fields.includes(k)))
    throw new EpEnvelopeError("failed-precondition", "invalid native service name record");
  const row = raw as Record<string, unknown>;
  if (row.v !== 1 || row.kind !== "service-name" || typeof row.accountPublicKey !== "string" || !isAccountNkey(row.accountPublicKey)
    || typeof row.space !== "string" || typeof row.endpoint !== "string" || typeof row.owner !== "string"
    || typeof row.claimReference !== "string" || !row.claimReference || row.claimReference.length > 512 || /[\u0000-\u001f]/.test(row.claimReference)
    || typeof row.requestId !== "string" || !/^[0-9a-f]{32}$/.test(row.requestId)
    || typeof row.requestDigest !== "string" || !isContractDigest(row.requestDigest))
    throw new EpEnvelopeError("failed-precondition", "invalid native service name record");
  spacePrefix(row.space); serviceNameKey(row.endpoint); assertDerivedOwnerToken(row.owner);
  const bound: NameRow = { v: 1, kind: "service-name", accountPublicKey: row.accountPublicKey, space: row.space,
    endpoint: row.endpoint, owner: row.owner, claimReference: row.claimReference, requestId: row.requestId, requestDigest: row.requestDigest };
  if (!Object.hasOwn(row, "state")) return bound;
  if (row.state !== "releasing" && row.state !== "released") throw new EpEnvelopeError("failed-precondition", "invalid service name state");
  return { ...bound, state: row.state, release: parseRelease(row.release) };
}

function parseRelease(raw: unknown): NameRelease {
  const row = raw as Partial<NameRelease> | null;
  if (!row || typeof row !== "object" || Object.keys(row).length !== 5 || typeof row.requester !== "string" ||
      typeof row.requestId !== "string" || !/^[0-9a-f]{32}$/.test(row.requestId) || typeof row.requestDigest !== "string" || !isContractDigest(row.requestDigest) ||
      typeof row.at !== "number" || !Number.isSafeInteger(row.at) || row.at <= 0 ||
      typeof row.membership !== "number" || !Number.isSafeInteger(row.membership) || row.membership <= 0)
    throw new EpEnvelopeError("failed-precondition", "invalid native service name release record");
  assertDerivedOwnerToken(row.requester);
  return { requester: row.requester, requestId: row.requestId, requestDigest: row.requestDigest, at: row.at, membership: row.membership };
}

export function nameBindingRef(row: NameRow, revision: number): ServiceNameBindingRef {
  return { revision, requestId: row.requestId };
}

export function projectServiceName(row: NameRow, revision: number): ServiceNameView {
  return { endpoint: row.endpoint, owner: row.owner, claimReference: row.claimReference,
    requestId: row.requestId, requestDigest: row.requestDigest, revision };
}

export async function readRestoredServiceNameEvidence(reg: LifecycleRegistry, row: NameRow, revision: number) {
  const read = restoreReaders.get(reg);
  if (!read) return undefined;
  const { accountPublicKey, space, endpoint, owner } = row;
  const result = await read({ accountPublicKey, space, endpoint, owner, binding: nameBindingRef(row, revision) });
  if (typeof result?.ownerActive !== "boolean" || typeof result.released !== "boolean" ||
      (result.released && (!Number.isSafeInteger(result.endedMembership) || result.endedMembership! <= 0)))
    throw new EpEnvelopeError("unavailable", "restored service name audit or membership is unreadable");
  return result;
}

export async function restoredNameNeedsRelease(reg: LifecycleRegistry, row: NameRow, revision: number): Promise<boolean> {
  const result = await readRestoredServiceNameEvidence(reg, row, revision);
  return result !== undefined && (result.released || !result.ownerActive);
}

/** One leader snapshot binds owner and revision. Missing is distinct from corrupt or deleted. */
export async function readNativeServiceName(reg: LifecycleRegistry, expected: NameContext, endpoint: string): Promise<ServiceNameView | undefined> {
  const found = await readStoredServiceName(reg, expected, endpoint);
  if (!found || "state" in found.row) return undefined;
  if (await restoredNameNeedsRelease(reg, found.row, found.revision)) return undefined;
  return projectServiceName(found.row, found.revision);
}

/** Includes unbound release rows for the release writer; normal authorization never sees them as bound. */
async function readStoredServiceName(reg: LifecycleRegistry, expected: NameContext, endpoint: string): Promise<{ row: StoredServiceName; revision: number } | undefined> {
  const binding = context(reg, expected), key = serviceNameKey(endpoint);
  const entry = await registryStores(reg).authKv.get(key);
  if (!entry) return undefined;
  if (entry.operation !== "PUT") throw new EpEnvelopeError("failed-precondition", "native service name has deletion history");
  const row = parseServiceNameRow(JSON.parse(decoder.decode(entry.value)));
  if (row.accountPublicKey !== binding.accountPublicKey || row.space !== binding.space || row.endpoint !== endpoint)
    throw new EpEnvelopeError("conflict", "native service name belongs to another account, space or endpoint");
  return { row, revision: entry.revision };
}

function nameRow(binding: NameContext, request: Extract<ServiceHostRequest, { operation: "name-bind" }>): NameRow {
  return { v: 1, kind: "service-name", accountPublicKey: binding.accountPublicKey, space: binding.space, endpoint: request.input.endpoint,
    owner: request.input.owner, claimReference: request.input.claimReference, requestId: request.requestId, requestDigest: contractDigest(request) };
}

/** The exact bytes a create-only binding of this parsed request stores, the same bytes
 *  {@link bindNativeServiceName} creates, so either writer recovers the other's identical binding. */
export function serviceNameRowBytes(binding: NameContext, request: Extract<ServiceHostRequest, { operation: "name-bind" }>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(nameRow(binding, request)));
}

/** Create-only storage for ordinary bindings after host authentication and claim verification. */
export async function bindNativeServiceName(reg: LifecycleRegistry, expected: NameContext,
  raw: Extract<ServiceHostRequest, { operation: "name-bind" }>): Promise<ServiceNameView> {
  const binding = context(reg, expected), request = parseServiceHostRequest(raw);
  if (request.operation !== "name-bind") throw new EpEnvelopeError("bad-request", "expected a service name binding request");
  if (request.input.expectedRevision !== 0)
    throw new EpEnvelopeError("failed-precondition", "service names are create-only; transfer and release are unsupported");
  const row = nameRow(binding, request);
  await createRowByteIdempotent(registryStores(reg).authKv, serviceNameKey(row.endpoint), row);
  const found = await readNativeServiceName(reg, binding, row.endpoint);
  if (!found || found.requestId !== row.requestId || found.requestDigest !== row.requestDigest
    || found.owner !== row.owner || found.claimReference !== row.claimReference)
    throw new EpEnvelopeError("unavailable", "service name write is not confirmed; retain its request identity");
  return found;
}

/** Application-service name decisions only. Native control endpoints retain their own authority. */
export function nativeServiceNameAuthority(reg: LifecycleRegistry, expected: NameContext): ServiceNameAuthority {
  const binding = context(reg, expected);
  return { authorize: async (endpoint, owner) => {
    const found = await readNativeServiceName(reg, binding, endpoint);
    return { authorized: found !== undefined && found.owner === owner, revision: found?.revision ?? 0 };
  } };
}
