/**
 * The bundle `cotal setup` writes as the folder's `index.js` (see personal-loader.ts). It holds no
 * plugin code of its own, so it is the same file in every release.
 */
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loaderDefinition } from "./personal-loader.js";
export default loaderDefinition(dirname(fileURLToPath(import.meta.url)));
