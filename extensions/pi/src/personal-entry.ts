import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cotalProgram } from "./entry.js";

/** `index.js` of the extension that setup installs for the person's own Pi. The program lies beside it. */
export default function personalCotal(pi: ExtensionAPI): Promise<void> {
  return cotalProgram(import.meta.url, "./cotal.mjs").default(pi, { entry: import.meta.url });
}
