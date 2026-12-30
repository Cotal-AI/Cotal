import { registry } from "@cotal-ai/core";
import type { DirectTerminalHost } from "@cotal-ai/workspace/attach";
import { homeCotalDir } from "@cotal-ai/workspace";
import { daemonPaths } from "./endpoint.js";

/** `cotal attach` for an agent on this computer: the Manager's own private socket, without the background service and without the mesh. */
const directTerminal: DirectTerminalHost = {
  kind: "direct-terminal",
  name: "hosted-manager",
  async open({ space, ...request }) {
    const { findManagerUnit } = await import("./manager-unit.js");
    const unit = await findManagerUnit(homeCotalDir(), space, daemonPaths(), false);
    if (!unit) return undefined;
    try { return await unit.terminal(request); }
    finally { unit.release(); }
  },
};
registry.register(directTerminal);
