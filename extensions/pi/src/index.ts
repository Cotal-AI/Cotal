/** @module index */
import "./connector.js"; // self-registers the "pi" connector
export { piConnector } from "./connector.js";
export { piSetupProvider } from "./setup.js";
/** The pi extension, for SDK embedders. It loads on the first call: the CLI imports this entry only for the connector. */
export const cotalMeshExtension: typeof import("./extension.js").default = async (pi, opts) => (await import("./extension.js")).default(pi, opts);
export { InboxTurn, type InboxSource } from "./inbox-turn.js"; // for SDK embedders driving their own session
export type { InboxItem, InboxScope, ExactDrainResult } from "./inbox-types.js"; // pi-owned public shapes (no connector-core leak)
