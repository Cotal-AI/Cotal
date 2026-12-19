import {
  ContractInvalidError, verifyClusterManifest, verifyClusterRoot, type ClusterCommand, type RegistryInstance,
} from "@cotal-ai/core";

export async function readDeclarations(
  readArtifact: (digest: string) => Promise<unknown>,
  digests: readonly string[],
  protocol: 1 | 2,
  exhaustive = false,
): Promise<{ commands: ClusterCommand[]; artifacts: RegistryInstance["artifacts"] }> {
  const commands: ClusterCommand[] = [];
  let artifacts: RegistryInstance["artifacts"] = "verified";
  for (const digest of digests) {
    try {
      const manifest = await readArtifact(digest.slice(7));
      const root = manifest === undefined ? undefined : verifyClusterManifest(digest, manifest).root;
      const document = root === undefined ? undefined : await readArtifact(root.slice(7));
      if (root !== undefined && document !== undefined) commands.push(...verifyClusterRoot(root, document, protocol).commands);
      else if (artifacts === "verified") artifacts = "missing";
    } catch (error) {
      if (!(error instanceof ContractInvalidError)) throw error;
      artifacts = "invalid";
    }
    if (!exhaustive && artifacts !== "verified") return { commands: [], artifacts };
  }
  // Two clusters declaring the same command make the instance's surface ambiguous.
  if (new Set(commands.map((c) => c.name)).size !== commands.length) artifacts = "invalid";
  return { commands: artifacts === "verified" ? commands : [], artifacts };
}
