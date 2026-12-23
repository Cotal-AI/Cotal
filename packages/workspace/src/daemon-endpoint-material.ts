/**
 * Where the material of an endpoint the delivery daemon serves lives in the secret store (A1).
 *
 * The signer holder writes it (`ensureDelivery` at start, the manager's renewal after) and the daemon
 * reads it. Both build every key here, so the writer and the reader cannot spell a key two ways. Every
 * key sits under the space's own segment and then under the endpoint's name, in the same store as
 * `delivery.creds`:
 *
 *   `<space segment>/endpoints/<endpoint>/<kind>`
 *
 * The instance id and the serve identity are load-or-create: the first start writes them with an
 * atomic create, and every later start reads the same values back. The same instance id makes a
 * restart a takeover of the same registration, and the same serve nkey keeps the issuance gate's
 * principal, so a restarted daemon is the instance it was.
 */
import { randomBytes } from "node:crypto";
import {
  ARTIFACT_STORE_MATERIAL_KIND, ARTIFACTS_ENDPOINT, artifactMaterialFingerprint, endpointToken, isArtifactStoreMaterialKinds, mintLifecycleUid, newIdentity, assertLifecycleToken, assertValidOwnerToken,
  type ArtifactStore, type Identity, type SecretStore,
} from "@cotal-ai/core";
import { segmentedKey } from "./space-segmentation.js";

/** The persisted instance id of the endpoint instance this daemon serves. */
export const DAEMON_ENDPOINT_INSTANCE_KIND = "instance-id";
/** The persisted serve identity, `{id, seed}` JSON. The seed signs every serve credential's nkey. */
export const DAEMON_ENDPOINT_SERVE_IDENTITY_KIND = "serve-identity.json";
/** The endpoint's current serve credential, minted behind the issuance fence. */
export const DAEMON_ENDPOINT_SERVE_CREDS_KIND = "serve.creds";
/** The credential that reads the endpoint's requests in the space's request account (SPEC 13.2). */
export const DAEMON_ENDPOINT_REQUEST_CREDS_KIND = "requests.creds";
/** The artifacts service's request-path store credential (profile `artifact-data`). */
export const ARTIFACT_DATA_CREDS_KIND = "artifact-data.creds";
/** The artifacts service's sweep credential (profile `artifact-sweeper`). */
export const ARTIFACT_SWEEPER_CREDS_KIND = "artifact-sweeper.creds";
/** The name of the artifact store a space's bytes live in (draft). Not a secret and not a grant: it
 *  names where bytes sit, never who may read them. Absent means the daemon's default store. */
export const ARTIFACT_STORE_BINDING_KIND = "store-binding";
/** How many bytes of files the space's owners may keep ({@link ArtifactStorageLimits}). */
export const ARTIFACT_LIMITS_KIND = "storage-limits.json";
/** The last passing bind proof of the bound material, written by whatever binds the store. */
export const ARTIFACT_STORE_PROOF_KIND = "store-proof.json";
/** The non-secret part of the last bind record, kept when the binding is removed. */
export const ARTIFACT_STORE_RETAINED_KIND = "store-retained.json";
/** What the daemon removed from the index when the space left a store, and what it left in that store. */
export const ARTIFACT_STORE_RESIDUE_KIND = "store-residue.json";
/** The key the daemon tags its artifact index rows with. It never leaves the secret store and the daemon. */
export const ARTIFACT_INDEX_KEY_KIND = "index-key";

/** The store key of one kind of an endpoint's material in a space. */
export function daemonEndpointKey(space: string, endpoint: string, kind: string): string {
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(kind) || kind.includes(".."))
    throw new Error(`daemonEndpointKey: "${kind}" is not a material kind`);
  return segmentedKey(`endpoints/${endpointToken(endpoint)}/${kind}`, space);
}

/** Read a load-or-create value: write `fresh` only while the key is absent, and adopt the stored
 *  value when another first writer won, so two first callers never keep values of their own. */
async function loadOrCreate(store: SecretStore, key: string, fresh: () => string): Promise<string> {
  const existing = await store.get(key);
  if (existing !== undefined) return existing;
  const value = fresh();
  if (await store.create(key, value)) return value;
  const won = await store.get(key);
  if (won === undefined) throw new Error(`${key} was created by another writer and is now absent`);
  return won;
}

/** The persisted instance id, created on first use. */
export async function loadOrCreateDaemonEndpointInstanceId(store: SecretStore, space: string, endpoint: string): Promise<string> {
  const key = daemonEndpointKey(space, endpoint, DAEMON_ENDPOINT_INSTANCE_KIND);
  return assertLifecycleToken((await loadOrCreate(store, key, mintLifecycleUid)).trim(), `${key}`);
}

/** The persisted instance id, or `undefined` when the signer holder has not registered yet. */
export async function readDaemonEndpointInstanceId(store: SecretStore, space: string, endpoint: string): Promise<string | undefined> {
  const key = daemonEndpointKey(space, endpoint, DAEMON_ENDPOINT_INSTANCE_KIND);
  const raw = await store.get(key);
  return raw === undefined ? undefined : assertLifecycleToken(raw.trim(), key);
}

function parseIdentity(raw: string, key: string): Identity {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`${key} is not JSON`); }
  const o = parsed as Partial<Identity> | null;
  if (o === null || typeof o !== "object" || typeof o.id !== "string" || !o.id.startsWith("U") || typeof o.seed !== "string" || !o.seed.startsWith("SU"))
    throw new Error(`${key} does not hold a user nkey identity`);
  return { id: o.id, seed: o.seed };
}

/** The persisted serve identity, created on first use. Only the signer holder calls this. */
export async function loadOrCreateDaemonEndpointServeIdentity(store: SecretStore, space: string, endpoint: string): Promise<Identity> {
  const key = daemonEndpointKey(space, endpoint, DAEMON_ENDPOINT_SERVE_IDENTITY_KIND);
  return parseIdentity(await loadOrCreate(store, key, () => JSON.stringify(newIdentity())), key);
}

/** The serve nkey's public id, or `undefined` before the first registration. The daemon reads only
 *  the public half: the seed rides inside the serve credential the signer holder mints. */
export async function readDaemonEndpointServeId(store: SecretStore, space: string, endpoint: string): Promise<string | undefined> {
  const key = daemonEndpointKey(space, endpoint, DAEMON_ENDPOINT_SERVE_IDENTITY_KIND);
  const raw = await store.get(key);
  return raw === undefined ? undefined : parseIdentity(raw, key).id;
}

/** A store name a binding may hold: lowercase, digits and dashes, at most 64 characters. */
const ARTIFACT_STORE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The artifact store `space` is bound to, or `undefined` when it has no binding. The value is taken
 *  exactly as stored, never trimmed, and anything that is not a store name throws before any caller
 *  can look it up. The refusal does not echo the value. */
export async function readArtifactStoreBinding(store: SecretStore, space: string): Promise<string | undefined> {
  const raw = await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_BINDING_KIND));
  if (raw === undefined) return undefined;
  if (!ARTIFACT_STORE_NAME.test(raw))
    throw new Error(`delivery: the artifact store binding for space "${space}" is not a store name; nothing was started`);
  return raw;
}

/** The store key of one material entry of a direct store: `endpoints/artifacts/material/<store>/<kind>`
 *  under the space's segment. The store name and the kind are checked as separate segments, so no
 *  material key can reach another endpoint entry (`instance-id`, the creds, the binding). */
export function artifactStoreMaterialKey(space: string, storeName: string, kind: string): string {
  if (!ARTIFACT_STORE_NAME.test(storeName)) throw new Error(`artifactStoreMaterialKey: "${storeName}" is not a store name`);
  if (!ARTIFACT_STORE_MATERIAL_KIND.test(kind) || kind.includes("..")) throw new Error(`artifactStoreMaterialKey: "${kind}" is not a material kind`);
  return segmentedKey(`endpoints/${endpointToken(ARTIFACTS_ENDPOINT)}/material/${storeName}/${kind}`, space);
}

/** The material kinds of a direct store, checked: a direct store without a valid list refuses. */
export function directStoreMaterialKinds(store: Pick<ArtifactStore, "name" | "materialKinds">): readonly string[] {
  if (!isArtifactStoreMaterialKinds(store.materialKinds))
    throw new Error(`artifact store "${store.name}" declares no valid material kinds`);
  return store.materialKinds;
}

/** One read of a direct store's material, so the proof, the fingerprint and the installed set all use
 *  the same bytes. A writer that changes an entry afterwards affects only the next read. */
export interface DirectMaterialSnapshot {
  store: string;
  kinds: readonly string[];
  entries: Readonly<Record<string, string | undefined>>;
  /** The stored proof record, `undefined` when there is none, or `"does not parse"`. */
  proof: ArtifactStoreProofRecord | "does not parse" | undefined;
}

export async function readDirectMaterialSnapshot(secrets: SecretStore, space: string, store: Pick<ArtifactStore, "name" | "materialKinds">): Promise<DirectMaterialSnapshot> {
  const kinds = directStoreMaterialKinds(store);
  const entries: Record<string, string | undefined> = {};
  for (const kind of kinds) entries[kind] = await secrets.get(artifactStoreMaterialKey(space, store.name, kind));
  return { store: store.name, kinds, entries, proof: await readArtifactStoreProof(secrets, space) };
}

/** A reader that serves only the snapshot's entries, and refuses any kind its store does not declare. */
export function snapshotMaterialReader(snapshot: DirectMaterialSnapshot): (kind: string) => Promise<string | undefined> {
  return async (kind) => {
    if (!snapshot.kinds.includes(kind)) throw new Error(`artifacts: "${kind}" is not material of the ${snapshot.store} store`);
    return snapshot.entries[kind];
  };
}

/** The fingerprint of a snapshot's entries in its kinds' order, or `undefined` when one is missing. */
export function directMaterialFingerprint(snapshot: Pick<DirectMaterialSnapshot, "kinds" | "entries">): string | undefined {
  const pairs: [string, string][] = [];
  for (const k of snapshot.kinds) {
    const v = snapshot.entries[k];
    if (v === undefined) return undefined;
    pairs.push([k, v]);
  }
  return artifactMaterialFingerprint(pairs);
}

/** Why the snapshot is not the material its proof record vouches for, or `undefined` when it is. A
 *  direct store always needs a record: material written without one is refused. The record must name
 *  this store, its kinds in order, the configId the store reads from this material, and these bytes. */
export function snapshotProofMismatch(snapshot: DirectMaterialSnapshot, configId: string | undefined): string | undefined {
  const p = snapshot.proof;
  if (p === undefined) return "it has no bind record";
  if (p === "does not parse") return "its bind record does not parse";
  if (p.store !== snapshot.store) return `its bind record is for the ${p.store} store`;
  if (p.kinds.length !== snapshot.kinds.length || p.kinds.some((k, n) => k !== snapshot.kinds[n])) return "its bind record names other material kinds";
  if (configId === undefined || p.configId !== configId) return "its bind record names another location";
  if (p.fingerprint !== directMaterialFingerprint(snapshot)) return "its bind record names other bytes";
  return undefined;
}

/** The last passing bind proof. Non-secret: the fingerprint is a digest of high-entropy keys. */
export interface ArtifactStoreProofRecord { at: string; store: string; configId: string; kinds: string[]; fingerprint: string; level: "bind"; outcome: "passed" }

const isProof = (v: unknown): v is ArtifactStoreProofRecord => {
  const o = v as Record<string, unknown> | null;
  return o !== null && typeof o === "object" && typeof o.at === "string" && typeof o.store === "string" && typeof o.configId === "string"
    && isArtifactStoreMaterialKinds(o.kinds) && typeof o.fingerprint === "string" && o.level === "bind" && o.outcome === "passed";
};

export async function readArtifactStoreProof(store: SecretStore, space: string): Promise<ArtifactStoreProofRecord | "does not parse" | undefined> {
  const raw = await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_PROOF_KIND));
  if (raw === undefined) return undefined;
  try { const v: unknown = JSON.parse(raw); return isProof(v) ? v : "does not parse"; } catch { return "does not parse"; }
}

/** The non-secret part of the last bind record, kept by `unbind`: which store's material stays stored,
 *  unused. Read by `show` instead of listing keys, which a secret store cannot do. */
export interface ArtifactStoreRetainedRecord { at: string; store: string; configId: string; kinds: string[] }

export async function readArtifactStoreRetained(store: SecretStore, space: string): Promise<ArtifactStoreRetainedRecord | "does not parse" | undefined> {
  const raw = await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_RETAINED_KIND));
  if (raw === undefined) return undefined;
  try {
    const o = JSON.parse(raw) as Record<string, unknown> | null;
    return o !== null && typeof o === "object" && typeof o.at === "string" && typeof o.store === "string" && typeof o.configId === "string" && isArtifactStoreMaterialKinds(o.kinds)
      ? (o as unknown as ArtifactStoreRetainedRecord) : "does not parse";
  } catch { return "does not parse"; }
}

/** What a takeover removed. `pending` is written before the first removal, `done` once nothing of the
 *  left store remains; `completed` is planned minus what the final scan still found. */
export interface ArtifactStoreResidueRecord {
  at: string;
  left: string;
  configId?: string;
  generation?: string;
  state: "pending" | "done";
  planned: Record<string, number>;
  completed?: Record<string, number>;
}

const isCounts = (v: unknown): v is Record<string, number> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && Object.values(v as object).every((n) => Number.isSafeInteger(n) && (n as number) >= 0);

export async function readArtifactStoreResidue(store: SecretStore, space: string): Promise<ArtifactStoreResidueRecord | "does not parse" | undefined> {
  const raw = await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_RESIDUE_KIND));
  if (raw === undefined) return undefined;
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw) as Record<string, unknown>; } catch { return "does not parse"; }
  const ok = o !== null && typeof o === "object" && typeof o.at === "string" && typeof o.left === "string"
    && (o.configId === undefined || typeof o.configId === "string") && (o.generation === undefined || typeof o.generation === "string")
    && (o.state === "pending" || o.state === "done") && isCounts(o.planned) && (o.completed === undefined || isCounts(o.completed))
    // A direct store left behind is known only by these two: a record without them names no store.
    && (o.left !== "direct" || (typeof o.configId === "string" && typeof o.generation === "string"));
  return ok ? (o as unknown as ArtifactStoreResidueRecord) : "does not parse";
}

export async function writeArtifactStoreResidue(store: SecretStore, space: string, record: ArtifactStoreResidueRecord): Promise<void> {
  await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_RESIDUE_KIND), JSON.stringify(record));
}

/** How many bytes of stored files a space allows. What is absent has no limit. */
export interface ArtifactStorageLimits {
  /** Everybody's files together. */
  space?: number;
  /** Each owner's files, unless `owners` names the owner. */
  each?: number;
  /** One owner's files, by its owner token. */
  owners?: Readonly<Record<string, number>>;
}

/** The storage limits of `space`, or `undefined` when it has none. A record that does not parse throws: a
 *  space with a broken limit is never served as one without a limit. */
export async function readArtifactStorageLimits(store: SecretStore, space: string): Promise<ArtifactStorageLimits | undefined> {
  const raw = await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_LIMITS_KIND));
  return raw === undefined ? undefined : storageLimits(raw, space);
}

/** Set the storage limits of `space`, or remove them. A daemon reads them at every upload's start. */
export async function writeArtifactStorageLimits(store: SecretStore, space: string, limits: ArtifactStorageLimits | undefined): Promise<void> {
  const key = daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_LIMITS_KIND);
  if (limits === undefined) return store.delete(key);
  const raw = JSON.stringify(limits);
  storageLimits(raw, space);
  await store.put(key, raw);
}

function storageLimits(raw: string, space: string): ArtifactStorageLimits {
  const bytes = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  // A name that no owner can have would limit nobody.
  const owner = (name: string) => { try { return assertValidOwnerToken(name) === name; } catch { return false; } };
  let o: unknown;
  try { o = JSON.parse(raw); } catch { o = undefined; }
  const l = o as { space?: unknown; each?: unknown; owners?: unknown } | null | undefined;
  const ok = l !== null && typeof l === "object" && !Array.isArray(l) && Object.keys(l).every((k) => k === "space" || k === "each" || k === "owners")
    && (l.space === undefined || bytes(l.space)) && (l.each === undefined || bytes(l.each))
    && (l.owners === undefined || (l.owners !== null && typeof l.owners === "object" && !Array.isArray(l.owners) && Object.entries(l.owners).every(([name, v]) => owner(name) && bytes(v))));
  if (!ok) throw new Error(`the artifact storage limits of space "${space}" do not parse`);
  return l as ArtifactStorageLimits;
}

const INDEX_KEY_BYTES = 32;

/** The key a space's artifact index rows are tagged with, created on first use. It is never replaced: rows
 *  tagged under a key that is lost cannot be used again. */
export async function artifactIndexKey(store: SecretStore, space: string): Promise<Uint8Array> {
  const key = daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_INDEX_KEY_KIND);
  return indexKeyBytes(key, await loadOrCreate(store, key, () => randomBytes(INDEX_KEY_BYTES).toString("base64url")));
}

/** That key, or `undefined` when the space has none yet. Writes nothing. */
export async function readArtifactIndexKey(store: SecretStore, space: string): Promise<Uint8Array | undefined> {
  const key = daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_INDEX_KEY_KIND);
  const raw = await store.get(key);
  return raw === undefined ? undefined : indexKeyBytes(key, raw);
}

function indexKeyBytes(key: string, raw: string): Uint8Array {
  const bytes = Buffer.from(raw.trim(), "base64url");
  if (bytes.byteLength !== INDEX_KEY_BYTES) throw new Error(`${key} does not hold a ${INDEX_KEY_BYTES}-byte key`);
  return bytes;
}

/** Bind a space to a direct store with material its caller has proven: the proof record first, then
 *  each entry in the record's kinds, then the binding last. A cut leaves a record that names other bytes
 *  than those stored, which the daemon refuses at its next stage; binding again repairs it. The values
 *  are written exactly as given, so the record's fingerprint is over the stored bytes. */
export async function writeArtifactStoreBound(secrets: SecretStore, space: string, bound: { store: string; entries: Readonly<Record<string, string>>; proof: ArtifactStoreProofRecord }): Promise<void> {
  const { store, entries, proof } = bound;
  if (proof.store !== store) throw new Error(`writeArtifactStoreBound: the bind record is for "${proof.store}", not "${store}"`);
  const named = Object.keys(entries);
  if (named.length !== proof.kinds.length || proof.kinds.some((k) => entries[k] === undefined))
    throw new Error("writeArtifactStoreBound: the entries are not exactly the bind record's kinds");
  if (directMaterialFingerprint({ kinds: proof.kinds, entries }) !== proof.fingerprint)
    throw new Error("writeArtifactStoreBound: the bind record's fingerprint is not over these entries");
  for (const kind of proof.kinds) artifactStoreMaterialKey(space, store, kind);
  await secrets.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_PROOF_KIND), JSON.stringify(proof));
  for (const kind of proof.kinds) await secrets.put(artifactStoreMaterialKey(space, store, kind), entries[kind]!);
  await secrets.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_BINDING_KIND), store);
}

/** Remove the binding, so the space is on the daemon's default store. Before that, the bind record's
 *  non-secret part is kept as the retained record; the record itself goes after the binding. The direct
 *  store's material entries stay. */
export async function clearArtifactStoreBinding(store: SecretStore, space: string): Promise<void> {
  const proof = await readArtifactStoreProof(store, space);
  if (proof !== undefined && proof !== "does not parse") {
    const retained: ArtifactStoreRetainedRecord = { at: proof.at, store: proof.store, configId: proof.configId, kinds: proof.kinds };
    await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_RETAINED_KIND), JSON.stringify(retained));
  }
  await store.delete(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_BINDING_KIND));
  await store.delete(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_PROOF_KIND));
}
