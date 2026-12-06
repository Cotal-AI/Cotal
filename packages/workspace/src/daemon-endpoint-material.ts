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
import { ARTIFACTS_ENDPOINT, artifactMaterialFingerprint, endpointToken, mintLifecycleUid, newIdentity, assertLifecycleToken, type Identity, type SecretStore } from "@cotal-ai/core";
import { segmentedKey } from "./space-segmentation.js";

/** The persisted instance id of the endpoint instance this daemon serves. */
export const DAEMON_ENDPOINT_INSTANCE_KIND = "instance-id";
/** The persisted serve identity, `{id, seed}` JSON. The seed signs every serve credential's nkey. */
export const DAEMON_ENDPOINT_SERVE_IDENTITY_KIND = "serve-identity.json";
/** The endpoint's current serve credential, minted behind the issuance fence. */
export const DAEMON_ENDPOINT_SERVE_CREDS_KIND = "serve.creds";
/** The artifacts service's request-path store credential (profile `artifact-data`). */
export const ARTIFACT_DATA_CREDS_KIND = "artifact-data.creds";
/** The artifacts service's sweep credential (profile `artifact-sweeper`). */
export const ARTIFACT_SWEEPER_CREDS_KIND = "artifact-sweeper.creds";
/** The name of the artifact store a space's bytes live in (draft). Not a secret and not a grant: it
 *  names where bytes sit, never who may read them. Absent means the daemon's default store. */
export const ARTIFACT_STORE_BINDING_KIND = "store-binding";
/** The last passing bind proof of the bound material, written by `cotal artifacts store bind` only. */
export const ARTIFACT_STORE_PROOF_KIND = "store-proof.json";
/** What the daemon removed from the index when the space left a store, and what it left in that store. */
export const ARTIFACT_STORE_RESIDUE_KIND = "store-residue.json";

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

/** The material kinds a store that takes bytes directly may read, beside `store-binding` (draft names). */
export const DIRECT_STORE_MATERIAL_KINDS: readonly string[] = Object.freeze(["s3-config.json", "s3-credentials.json"]);

/** A read-only reader of a direct store's material for one space: it reads only the kinds above, under
 *  this space's artifacts endpoint, and never hands out the secret store itself. */
export function directMaterialReader(store: SecretStore, space: string): (kind: string) => Promise<string | undefined> {
  return async (kind) => {
    if (!DIRECT_STORE_MATERIAL_KINDS.includes(kind)) throw new Error(`artifacts: "${kind}" is not a direct store's material`);
    return store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, kind));
  };
}

/** One read of a direct store's material, so the proof, the fingerprint and the installed set all use
 *  the same bytes. A writer that changes an entry afterwards affects only the next read. */
export interface DirectMaterialSnapshot {
  entries: Readonly<Record<string, string | undefined>>;
  /** The stored proof record, `undefined` when there is none, or `"does not parse"`. */
  proof: ArtifactStoreProofRecord | "does not parse" | undefined;
}

export async function readDirectMaterialSnapshot(store: SecretStore, space: string): Promise<DirectMaterialSnapshot> {
  const entries: Record<string, string | undefined> = {};
  for (const kind of DIRECT_STORE_MATERIAL_KINDS) entries[kind] = await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, kind));
  return { entries, proof: await readArtifactStoreProof(store, space) };
}

/** A reader that serves only the snapshot's entries, under the same kind check as {@link directMaterialReader}. */
export function snapshotMaterialReader(snapshot: DirectMaterialSnapshot): (kind: string) => Promise<string | undefined> {
  return async (kind) => {
    if (!DIRECT_STORE_MATERIAL_KINDS.includes(kind)) throw new Error(`artifacts: "${kind}" is not a direct store's material`);
    return snapshot.entries[kind];
  };
}

/** The fingerprint of a direct store's material entries, or `undefined` when one is missing. */
export function directMaterialFingerprint(entries: Readonly<Record<string, string | undefined>>): string | undefined {
  const values = DIRECT_STORE_MATERIAL_KINDS.map((k) => entries[k]);
  return values.every((v): v is string => v !== undefined) ? artifactMaterialFingerprint(values) : undefined;
}

/** Whether the snapshot is the material its proof record vouches for: `true` with no record (material
 *  written without the command), `false` when the record does not parse or names other bytes. */
export function snapshotMatchesProof(snapshot: DirectMaterialSnapshot): boolean {
  if (snapshot.proof === undefined) return true;
  return snapshot.proof !== "does not parse" && snapshot.proof.fingerprint === directMaterialFingerprint(snapshot.entries);
}

/** The last passing bind proof. Non-secret: the fingerprint is a digest of high-entropy keys. */
export interface ArtifactStoreProofRecord { at: string; store: string; configId: string; fingerprint: string; level: "bind"; outcome: "passed" }

const isProof = (v: unknown): v is ArtifactStoreProofRecord => {
  const o = v as Record<string, unknown> | null;
  return o !== null && typeof o === "object" && typeof o.at === "string" && typeof o.store === "string" && typeof o.configId === "string"
    && typeof o.fingerprint === "string" && o.level === "bind" && o.outcome === "passed";
};

export async function readArtifactStoreProof(store: SecretStore, space: string): Promise<ArtifactStoreProofRecord | "does not parse" | undefined> {
  const raw = await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_PROOF_KIND));
  if (raw === undefined) return undefined;
  try { const v: unknown = JSON.parse(raw); return isProof(v) ? v : "does not parse"; } catch { return "does not parse"; }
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

/** Bind a space to a direct store with material its caller has proven: the proof record first, then
 *  the material, then the binding last. A cut leaves a record that names other bytes than those
 *  stored, which the daemon refuses at its next stage; rerunning the bind repairs it. The values are
 *  written exactly as given, so the record's fingerprint is over the stored bytes. */
export async function writeArtifactStoreBound(store: SecretStore, space: string, bound: { store: string; config: string; credentials: string; proof: ArtifactStoreProofRecord }): Promise<void> {
  await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_PROOF_KIND), JSON.stringify(bound.proof));
  await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "s3-credentials.json"), bound.credentials);
  await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "s3-config.json"), bound.config);
  await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_BINDING_KIND), bound.store);
}

/** Remove the binding, so the space is on the daemon's default store, then the proof record. The
 *  direct store's material entries stay. */
export async function clearArtifactStoreBinding(store: SecretStore, space: string): Promise<void> {
  await store.delete(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_BINDING_KIND));
  await store.delete(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_PROOF_KIND));
}

/** Write a space's direct store material: the two entries the `s3` store reads, and the binding that
 *  selects it. The values are not checked here; the store checks them when it proves. Any proof record
 *  is removed first, since it cannot vouch for material written this way. */
export async function writeArtifactStoreS3Material(store: SecretStore, space: string, material: { config: unknown; credentials: unknown }): Promise<void> {
  await store.delete(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_PROOF_KIND));
  await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "s3-config.json"), JSON.stringify(material.config));
  await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "s3-credentials.json"), JSON.stringify(material.credentials));
  await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_STORE_BINDING_KIND), "s3");
}
