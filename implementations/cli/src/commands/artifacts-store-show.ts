/**
 * `cotal artifacts store show`: what the space is bound to, read from the entries the daemon reads, and
 * what the daemon reports when it can be asked. Writes nothing and takes no lock.
 */
import type { ArtifactStore, ArtifactStoreInspection } from "@cotal-ai/core";
import {
  directMaterialFingerprint, readArtifactStoreBinding, readArtifactStoreProof, readArtifactStoreResidue, readArtifactStoreRetained, readDirectMaterialSnapshot, snapshotProofMismatch, presentationOf, writeResult,
  type ArtifactStoreRetainedRecord, type Report,
} from "@cotal-ai/workspace";
import type { ArtifactsValues } from "./artifacts-store.js";
import { askHolders, askServeState, assertLocalAuthority, neverStarted, storeProvider, storeTarget, type Holders } from "./artifacts-store-target.js";

type Proof = { state: "does not parse" } | { at: string; store: string; configId: string; kinds: string[]; matchesStored: boolean; locationChecked?: false };

/** The bound store's settings, read by the installed store's own `inspect`, or why they were not read. */
async function settingsOf(provider: ArtifactStore | undefined, bound: string, space: string, read: (kind: string) => Promise<string | undefined>): Promise<ArtifactStoreInspection | { unread: string }> {
  if (provider === undefined) return { unread: `the ${bound} store is not installed here, so its settings were not read` };
  if (provider.inspect === undefined) return { unread: `the ${bound} store does not report its settings` };
  try { return await provider.inspect(space, { material: read }); }
  catch (error) { return { unread: (error as Error).message.replace(/; nothing was started$/, "") }; }
}

/** The bound direct store's settings and whether its bind record vouches for the stored material.
 *  The bytes are checked from the record alone: a record that names the bound store lists its material
 *  kinds in order, so the stored entries are read under those kinds and compared with the record's
 *  fingerprint, with or without the store installed. The store's own `inspect`, when installed, adds
 *  its settings and checks that the record's location is the one the material names. */
async function boundView(t: { store: Parameters<typeof readDirectMaterialSnapshot>[0]; space: string }, bound: string): Promise<{ settings?: ArtifactStoreInspection | { unread: string }; proof?: Proof }> {
  const record = await readArtifactStoreProof(t.store, t.space);
  if (record === "does not parse") return { proof: { state: "does not parse" } };
  const provider = await storeProvider(bound).catch(() => undefined);
  // The kinds to read: the installed store's own, or else the record's when it names this store.
  const kinds = provider?.direct === true ? provider.materialKinds : record?.store === bound ? record.kinds : undefined;
  const snapshot = kinds === undefined ? undefined : await readDirectMaterialSnapshot(t.store, t.space, { name: bound, materialKinds: kinds }).catch(() => undefined);
  const read = async (kind: string) => snapshot?.entries[kind];
  const settings = provider === undefined ? { unread: `the ${bound} store is not installed here, so its settings were not read` }
    : provider.direct === true ? await settingsOf(provider, bound, t.space, read) : undefined;
  if (record === undefined) return { settings };
  const bytesMatch = snapshot !== undefined && record.store === bound
    && record.kinds.length === snapshot.kinds.length && record.kinds.every((k, n) => k === snapshot.kinds[n])
    && directMaterialFingerprint(snapshot) === record.fingerprint;
  // With the store installed, the whole check the daemon makes; without it, the bytes alone.
  const configId = settings !== undefined && !("unread" in settings) ? settings.configId : undefined;
  const matchesStored = provider?.direct === true ? snapshot !== undefined && snapshotProofMismatch(snapshot, configId) === undefined : bytesMatch;
  return { settings, proof: { at: record.at, store: record.store, configId: record.configId, kinds: record.kinds, matchesStored, ...(provider?.direct === true ? {} : { locationChecked: false }) } };
}

export async function showStore(values: ArtifactsValues): Promise<void> {
  const t = await storeTarget(values);
  assertLocalAuthority(t, neverStarted(t));
  const target = { space: t.space, root: t.root };
  const bound = await readArtifactStoreBinding(t.store, t.space).catch(() => "does not parse");
  const direct = bound !== undefined && bound !== "jetstream" && bound !== "does not parse";
  const { settings, proof } = direct ? await boundView(t, bound) : {};
  // After an unbind the store's material stays; the retained record says whose, without reading it.
  const retained = direct ? undefined : await readArtifactStoreRetained(t.store, t.space);
  const kept = retained !== undefined && retained !== "does not parse" ? retained : undefined;
  const residue = await readArtifactStoreResidue(t.store, t.space);
  const serve = await askServeState(t);
  const holders = serve === undefined ? undefined : await askHolders(t);
  const result = {
    kind: "artifact-store",
    binding: bound ?? null,
    store: bound ?? "jetstream",
    ...(settings !== undefined ? { settings } : {}),
    ...(proof !== undefined ? { lastBindProof: proof } : {}),
    ...(kept !== undefined ? { kept: { store: kept.store, kinds: kept.kinds, configId: kept.configId, at: kept.at, inUse: false } } : {}),
    ...(residue !== undefined ? { residue } : {}),
    daemon: serve === undefined ? { reachable: false } : { reachable: true, serveState: serve, ...(holders && !("unanswered" in holders) ? { holders } : {}) },
  };
  const named = (configId: string): string | undefined =>
    [proof && !("state" in proof) ? proof : undefined, kept].find((r) => r !== undefined && r.configId === configId)?.store;
  const blocks = showBlocks(t.space, bound, settings, proof, residue, serve, holders, named);
  if (kept !== undefined) blocks.push({ kind: "lines", lines: [keptLine(kept)] });
  writeResult(presentationOf(values), { command: "artifacts", target, result }, (): Report => ({ sections: [{ title: "Artifact store", blocks }] }));
}

function keptLine(kept: ArtifactStoreRetainedRecord): string {
  return `The ${kept.store} store's material (${kept.kinds.join(", ")}; configId ${kept.configId.slice(0, 12)}) is kept from a binding removed after ${kept.at}, and is not in use.`;
}

type Block = Report["sections"][number]["blocks"][number];

function showBlocks(space: string, bound: string | undefined, settings: ArtifactStoreInspection | { unread: string } | undefined, proof: Proof | undefined,
  residue: Awaited<ReturnType<typeof readArtifactStoreResidue>>, serve: Record<string, unknown> | undefined, holders: Holders | { unanswered: string } | undefined,
  named: (configId: string) => string | undefined): Block[] {
  const rows: [string, string][] = [["Space", space], ["Store", bound === undefined ? "jetstream (no binding: the default)" : bound === "does not parse" ? "the binding is not a store name" : bound]];
  const lines: string[] = [];
  if (settings !== undefined && "unread" in settings) lines.push(settings.unread);
  else if (settings !== undefined) {
    for (const [k, v] of Object.entries(settings.settings)) rows.push([k, v === "" ? "(none)" : String(v)]);
    if (settings.configId) rows.push(["configId", settings.configId.slice(0, 12)]);
    if (settings.credentials) rows.push(["credentials", settings.credentials]);
    for (const [role, state] of Object.entries(settings.roles ?? {})) rows.push([`key: ${role}`, state]);
  }
  if (proof === undefined) rows.push(["Last bind proof", bound === undefined || bound === "jetstream" ? "none (the default store needs none)" : "none recorded; the delivery daemon refuses this store until it is bound again"]);
  else if ("state" in proof) rows.push(["Last bind proof", "the record does not parse; bind the store again"]);
  else {
    rows.push(["Last bind proof", `passed ${proof.at}`], ["Material kinds", proof.kinds.join(", ")]);
    if (proof.matchesStored === false) lines.push("The stored material and the last bind proof disagree; bind the store again.");
    if (proof.locationChecked === false) lines.push("The store is not installed here, so the stored bytes were checked against the last bind proof but its location was not.");
  }
  if (residue !== undefined && residue !== "does not parse") {
    const direct = residue.left === "direct";
    const name = direct ? `a direct store${residue.configId && named(residue.configId) ? ` (${named(residue.configId)})` : ""}` : residue.left;
    const tool = direct ? "The store's own tool removes that generation's bytes." : "`cotal clean store` with the mesh stopped removes its bytes.";
    lines.push(residue.state === "pending"
      ? `A change away from ${name} is not finished; the delivery daemon finishes it at its next start.`
      : `An old generation to remove: ${name}${residue.configId ? ` (configId ${residue.configId.slice(0, 12)}, generation ${residue.generation})` : ""}, left ${residue.at}. ${tool}`);
  }
  if (serve === undefined) lines.push("The delivery daemon was not asked: the mesh is not running, or it does not serve artifacts.");
  else if (serve.bound === true) {
    const s = serve.state as Record<string, unknown>;
    rows.push(["Daemon", `serving at epoch ${String(s.epoch)}`]);
    if (s.proofFailed === true) lines.push("The store failed its last daily proof; new links are refused until it proves again.");
  } else rows.push(["Daemon", notServing(serve)]);
  if (holders !== undefined && !("unanswered" in holders)) {
    const owner = holders.marker === null ? "belongs to jetstream"
      : `belongs to a direct store${named(holders.marker.configId) ? ` (${named(holders.marker.configId)})` : ""} at configId ${holders.marker.configId.slice(0, 12)}`;
    rows.push(["Index", owner]);
    rows.push(["Live rows", `${holders.capped ? "at least " : ""}${holders.live}`]);
    if (!holders.consistent) lines.push("The artifact index holds rows of two stores. Store changes are refused until nothing is live and `cotal clean store` has run with the mesh stopped.");
  }
  return [{ kind: "fields", rows }, ...(lines.length ? [{ kind: "lines" as const, lines }] : [])];
}

/** The daemon row for an endpoint that does not serve: a held credential whose connection retries or
 *  closed is named with its epoch; an older daemon that sends no `connection` keeps its cause. */
function notServing(serve: Record<string, unknown>): string {
  const credential = serve.credential as { epoch?: unknown } | undefined;
  if (serve.connection === "retrying" && credential)
    return `not serving: credential at epoch ${String(credential.epoch)} retrying since ${String(serve.since)}: ${String(serve.lastError)}`;
  if (serve.connection === "closed" && credential) return `not serving: credential at epoch ${String(credential.epoch)}, connection closed`;
  return `not serving artifacts: ${String(serve.cause)}`;
}
