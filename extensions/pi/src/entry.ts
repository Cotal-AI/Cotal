import { createRequire } from "node:module";
import * as tui from "@earendil-works/pi-tui";
import type * as Cotal from "./standalone.js";

/**
 * Cotal's program at `file`, loaded by Node. Pi's extension loader translates every file it is given before it runs it, and all of Cotal's code
 * takes it about 7 seconds. It keeps the result in the system's temporary folder, so that came back after each restart of the computer and
 * after each update of Cotal. Only the small file that calls this goes through the loader.
 *
 * Pi's packages must come from that loader, since Node finds them only where they are installed beside Cotal. The loader has Node import an ES
 * module first and translates it only when that fails. The import of pi-tui above is what fails there: an `import()` alone would fail later.
 */
export function cotalProgram(url: string, file: string): typeof Cotal {
  const cotal = createRequire(url)(file) as typeof Cotal;
  cotal.lendPiPackages({
    tui: () => Promise.resolve(tui),
    codingAgent: () => import("@earendil-works/pi-coding-agent"),
    ai: () => import("@earendil-works/pi-ai"),
  });
  return cotal;
}
