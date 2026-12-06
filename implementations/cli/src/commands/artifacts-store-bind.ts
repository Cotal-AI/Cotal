/**
 * `cotal artifacts store bind s3` and `unbind`. The order is the safety argument:
 *
 *  1. refuse at once when it cannot confirm, before anything reaches the bucket;
 *  2. read the key file once, without following a link, and build the config from the flags;
 *  3. check both with the store's own parser, with no network;
 *  4. ask the delivery daemon what the index holds and who owns it (unless nothing can be there);
 *  5. prove the bucket with the store's own bind proof; a failure writes nothing;
 *  6. confirm; take the root's lock; ask the daemon again; write the proof record first, the binding
 *     last.
 */
import { artifactMaterialFingerprint, type ArtifactStore } from "@cotal-ai/core";
import {
  CommandFailure, clearArtifactStoreBinding, codeSpan, presentationOf, readArtifactStoreBinding, readDirectMaterialSnapshot, releaseMaintenanceLock,
  writeArtifactStoreBound, writeResult, type ArtifactStoreProofRecord, type MaintenanceLock, type Report,
} from "@cotal-ai/workspace";
import { acquireStackOperationLock, readStackJournal } from "../lib/stack-journal.js";
import { shellWord } from "../lib/endpoint-errors.js";
import {
  assertCanConfirm, confirmed, readCredentials, writeUnchanged, type ArtifactsValues,
} from "./artifacts-store.js";
import {
  askHolders, assertLocalAuthority, inspectMaterial, memoryMaterial, neverStarted, storeProvider, storeTarget, unansweredRefusal,
  type Holders, type StoreTarget,
} from "./artifacts-store-target.js";

const CONFIG = "s3-config.json";
const CREDS = "s3-credentials.json";

/** What the index allows: undefined when the move is allowed, else the refusal. Compares with the
 *  index's owner (the marker), never with the configured binding. */
export function indexRefusal(space: string, h: Holders, target: { direct: false } | { direct: true; configId: string }): CommandFailure | undefined {
  const n = `${h.capped ? "at least " : ""}${h.live}`;
  if (!h.consistent)
    return new CommandFailure("refused", "CONFLICT", `space ${space}'s artifact index holds rows of two stores; nothing was changed`, { target: { space }, remedy: "wait until nothing is live, then run `cotal clean store` with the mesh stopped" });
  if (h.live === 0) return undefined;
  if (h.marker === null) return target.direct
    ? new CommandFailure("refused", "CONFLICT", `space ${space} holds ${n} live artifact rows in jetstream; leaving it would make them unreachable; nothing was changed`, { target: { space }, remedy: "wait until they lapse, then bind again" })
    : undefined;
  if (!target.direct)
    return new CommandFailure("refused", "CONFLICT", `space ${space} holds ${n} live artifact rows in s3 (configId ${h.marker.configId.slice(0, 12)}); leaving it would make them unreachable; nothing was changed`, { target: { space }, remedy: "wait until they lapse, then unbind" });
  if (h.marker.configId !== target.configId)
    return new CommandFailure("refused", "CONFLICT", `space ${space} holds ${n} live artifact rows in another bucket (configId ${h.marker.configId.slice(0, 12)}); nothing was changed`, { target: { space }, remedy: "bind that bucket again, or wait until nothing is live" });
  return undefined;
}

/** The credentials re-serialized from their parsed form, so the stored bytes (and the fingerprint over
 *  them) do not depend on the file's formatting. A parse failure names no byte of the file. */
function normalizedCredentials(raw: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new CommandFailure("refused", "USAGE_INVALID", "the credentials are not JSON; nothing was changed"); }
  return JSON.stringify(parsed);
}

/** The command that applies a change the daemon reads at its start. Never run here. */
export function applyCommand(t: StoreTarget, never: boolean): string {
  if (never || t.held !== undefined) return "It takes effect at the next `cotal up`.";
  const journal = readStackJournal(t.root)?.journal;
  if (journal !== undefined && journal.members.some((m) => m.role === "delivery"))
    return `Apply it with ${codeSpan(`cotal service stop stack-delivery --space ${shellWord(t.space)} --yes`)}, then ${codeSpan(`cotal up --root ${shellWord(t.root)} --space ${shellWord(t.space)}`)}.`;
  return `Apply it from ${shellWord(t.root)} with ${codeSpan("cotal down --yes")}, then ${codeSpan("cotal up --serve artifacts")}.`;
}

/** How the index was judged. `owner-not-checked` is only for a mesh that is not running at all, on a
 *  rebind of the bucket already bound; any answer the daemon gives is judged. */
type Judged = "checked" | "nothing-there" | "owner-not-checked";

/** Ask the daemon and refuse per the index, unless nothing can be there. */
async function judgeIndex(t: StoreTarget, never: boolean, sameConfig: boolean, target: { direct: false } | { direct: true; configId: string }): Promise<Judged> {
  if (never) return "nothing-there";
  const h = await askHolders(t);
  if ("unanswered" in h) {
    if (sameConfig && h.offline) return "owner-not-checked";
    throw unansweredRefusal(t, h.unanswered);
  }
  const refusal = indexRefusal(t.space, h, target);
  if (refusal) throw refusal;
  return "checked";
}

/** Whether the stored binding is s3 at `configId`: read fresh, so the check under the lock sees what
 *  another writer may have changed since the first read. */
async function storedIsSameBucket(t: StoreTarget, provider: ArtifactStore, configId: string): Promise<boolean> {
  const bound = await readArtifactStoreBinding(t.store, t.space).catch(() => undefined);
  if (bound !== "s3") return false;
  const stored = await readDirectMaterialSnapshot(t.store, t.space);
  if (stored.entries[CONFIG] === undefined) return false;
  return (await inspectMaterial(provider, t.space, stored.entries).catch(() => undefined))?.configId === configId;
}

/** Hold the root's lock for the writes only. Released on every exit. */
async function underLock<T>(t: StoreTarget, work: () => Promise<T>): Promise<T> {
  const lock: MaintenanceLock = acquireStackOperationLock(t.root, "artifacts store");
  try { return await work(); } finally { releaseMaintenanceLock(lock); }
}

export async function bindS3(values: ArtifactsValues): Promise<void> {
  assertCanConfirm(values, "artifacts store bind", values.credentials === "-");
  const t = await storeTarget(values);
  const never = neverStarted(t);
  assertLocalAuthority(t, never);
  const credentials = normalizedCredentials(await readCredentials(values.credentials!));
  const config = JSON.stringify({
    ...(values.endpoint !== undefined ? { endpoint: values.endpoint } : {}), region: values.region, bucket: values.bucket,
    forcePathStyle: values["path-style"] === true, ...(values["link-ttl"] !== undefined ? { linkTtlSeconds: Number(values["link-ttl"]) } : {}),
  });
  const provider = await storeProvider("s3");
  const entries = { [CONFIG]: config, [CREDS]: credentials };
  const inspected = await inspectMaterial(provider, t.space, entries);
  const missing = inspected.credentials ?? Object.entries(inspected.roles ?? {}).find(([, s]) => s !== "present")?.[0];
  if (missing !== undefined || inspected.configId === undefined)
    throw new CommandFailure("refused", "USAGE_INVALID", inspected.credentials === "absent" ? "the credentials are missing; nothing was changed" : inspected.credentials ? "the credentials do not parse; nothing was changed" : `the credentials have no usable key for ${missing}; nothing was changed`, { remedy: "give every role its key pair, as the role table in the docs lists" });
  const configId = inspected.configId;
  const target = { space: t.space, root: t.root };
  await judgeIndex(t, never, await storedIsSameBucket(t, provider, configId), { direct: true, configId });
  const fingerprint = artifactMaterialFingerprint([config, credentials]);
  const proofRecord: ArtifactStoreProofRecord = { at: new Date().toISOString(), store: "s3", configId, fingerprint, level: "bind", outcome: "passed" };
  // The proof, with nothing written yet.
  const space = provider.open(t.space, memoryMaterial(entries));
  try { await space.prove(); }
  catch (error) {
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${(error as Error).message.replace(/^artifact-store-s3: /, "")}; nothing was changed`, { target, remedy: "fix the bucket or the keys, then run this again" });
  } finally { space.close?.(); }
  const settings = inspected.settings;
  const where = `${settings.bucket} at ${settings.endpoint || "AWS"} (${settings.region})`;
  if (!(await confirmed(values, `Bind space ${t.space} to s3 bucket ${where}? The bind proof passed. The delivery daemon uses it once it restarts.`))) {
    writeUnchanged(values, target, { kind: "artifact-store-bind", confirmed: false }, "Nothing bound", ["Nothing was written."]);
    return;
  }
  // Time passed at the prompt: under the lock, the binding, the material and the index are read
  // again, and the outcome of that check is the one reported.
  const { finalJudged, unchanged } = await underLock(t, async () => {
    const neverNow = never && neverStarted(t);
    const finalJudged = await judgeIndex(t, neverNow, await storedIsSameBucket(t, provider, configId), { direct: true, configId });
    const stored = await readDirectMaterialSnapshot(t.store, t.space);
    const unchanged = (await readArtifactStoreBinding(t.store, t.space).catch(() => undefined)) === "s3" && stored.entries[CONFIG] === config && stored.entries[CREDS] === credentials;
    await writeArtifactStoreBound(t.store, t.space, { store: "s3", config, credentials, proof: proofRecord });
    return { finalJudged, unchanged };
  });
  const lines = [
    `Space ${t.space} is bound to s3 bucket ${where}. The bind proof passed and is recorded.`,
    ...(finalJudged === "owner-not-checked" ? ["The mesh is not running, so the index's owner was not checked; the daemon checks it at its next start."] : []),
    applyCommand(t, never),
    "If an upload lands in the old store before the daemon restarts, the daemon refuses to serve artifacts at its start and names the command that puts the binding back; nothing is lost.",
  ];
  writeResult(presentationOf(values), { command: "artifacts", target, result: { kind: "artifact-store-bind", store: "s3", configId, settings, lastBindProof: { at: proofRecord.at, matchesStored: true }, ownerChecked: finalJudged !== "owner-not-checked" }, ...(unchanged ? { noOp: true } : {}) },
    (): Report => ({ sections: [{ title: unchanged ? "Already bound; bind proof refreshed" : "Bound to s3", blocks: [{ kind: "lines", lines }] }] }));
}

export async function unbind(values: ArtifactsValues): Promise<void> {
  assertCanConfirm(values, "artifacts store unbind", false);
  const t = await storeTarget(values);
  const never = neverStarted(t);
  assertLocalAuthority(t, never);
  const target = { space: t.space, root: t.root };
  const bound = await readArtifactStoreBinding(t.store, t.space).catch(() => "does not parse");
  if (bound === undefined) {
    writeUnchanged(values, target, { kind: "artifact-store-unbind", store: "jetstream" }, "Already on the default store", [`Space ${t.space} has no binding, so it uses jetstream. Nothing was written.`]);
    return;
  }
  await judgeIndex(t, never, false, { direct: false });
  if (!(await confirmed(values, `Unbind space ${t.space} from ${bound}? The delivery daemon uses jetstream once it restarts. Nothing is live in ${bound} for this space.`))) {
    writeUnchanged(values, target, { kind: "artifact-store-unbind", confirmed: false }, "Nothing changed", ["Nothing was written."]);
    return;
  }
  await underLock(t, async () => {
    // Under the lock, read again: the binding may have changed while the operator read the prompt.
    if ((await readArtifactStoreBinding(t.store, t.space).catch(() => "does not parse")) === undefined) return;
    await judgeIndex(t, never && neverStarted(t), false, { direct: false });
    await clearArtifactStoreBinding(t.store, t.space);
  });
  writeResult(presentationOf(values), { command: "artifacts", target, result: { kind: "artifact-store-unbind", store: "jetstream", left: bound } },
    (): Report => ({ sections: [{ title: "Unbound", blocks: [{ kind: "lines", lines: [`Space ${t.space} is back on jetstream. The ${bound} settings and keys stay stored, unused.`, applyCommand(t, never)] }] }] }));
}
