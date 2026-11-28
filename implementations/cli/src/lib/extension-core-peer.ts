import { extensionCorePeerProblem, type InstalledExtensionPackage } from "@cotal-ai/workspace";
import { seedWriterKind } from "../seed/paths.js";

export function assertLegacyExtensionCorePeer(pkg: string, metadata: InstalledExtensionPackage): void {
  if (metadata.cotal !== undefined) return;
  const range = metadata.peerDependencies?.["@cotal-ai/core"];
  if (range === undefined || range === "*") return;
  const problem = extensionCorePeerProblem(pkg, range, { checkout: seedWriterKind() === "checkout" });
  if (problem) throw new Error(problem);
}
