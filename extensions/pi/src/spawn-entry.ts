import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindSpawnSkillHost, requireSpawnDiscovery } from "./spawn-discovery.js";
import cotalMesh from "./standalone.js";

export default async function spawnedCotalMesh(pi: ExtensionAPI): Promise<void> {
  requireSpawnDiscovery();
  await bindSpawnSkillHost();
  return cotalMesh(pi);
}
