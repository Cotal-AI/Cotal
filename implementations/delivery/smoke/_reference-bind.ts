/**
 * Bind a space to the reference direct store the way a provisioner does: the store's own inspection
 * names the location, its proof runs, and the bind record, the material and the binding are written
 * through `writeArtifactStoreBound`. Test-only.
 */
import type { SecretStore } from "@cotal-ai/core";
import { directMaterialFingerprint, writeArtifactStoreBound, type ArtifactStoreProofRecord } from "@cotal-ai/workspace";
import { REFERENCE_DIRECT_STORE, REFERENCE_MATERIAL_KIND, referenceConfigId, referenceMaterial, type ReferenceSettings } from "@cotal-ai/reference-direct-store";

/** The bind record and entries for `settings`, without writing them. */
export function referenceBinding(settings: ReferenceSettings): { entries: Record<string, string>; proof: ArtifactStoreProofRecord } {
  const kinds = [REFERENCE_MATERIAL_KIND];
  const entries = { [REFERENCE_MATERIAL_KIND]: referenceMaterial(settings) };
  const fingerprint = directMaterialFingerprint({ kinds, entries })!;
  return { entries, proof: { at: new Date().toISOString(), store: REFERENCE_DIRECT_STORE, configId: referenceConfigId(settings), kinds, fingerprint, level: "bind", outcome: "passed" } };
}

/** Write the binding for `settings` into `store`. */
export async function bindReference(store: SecretStore, space: string, settings: ReferenceSettings): Promise<void> {
  await writeArtifactStoreBound(store, space, { store: REFERENCE_DIRECT_STORE, ...referenceBinding(settings) });
}

/** The store's own server, for a suite of a package that does not depend on it. */
export { referenceServer, stopReferenceServers } from "@cotal-ai/reference-direct-store";
