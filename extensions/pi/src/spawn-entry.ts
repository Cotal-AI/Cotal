import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindSpawnSkillHost, requireSpawnDiscovery } from "./spawn-discovery.js";
import { cotalProgram } from "./entry.js";

export default async function spawnedCotalMesh(pi: ExtensionAPI): Promise<void> {
  requireSpawnDiscovery();
  await bindSpawnSkillHost();
  return cotalProgram(import.meta.url, "./standalone.js").default(pi);
}
