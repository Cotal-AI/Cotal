import { CommandFailure } from "@cotal-ai/workspace";
import { withAppMutation } from "./agent-app-admission.js";
import type { DaemonPaths } from "./endpoint.js";
import { agentAppRequest as legacyAgentAppRequest } from "./desktop-agent-apps.js";
import { createAgentAppRequest } from "./agent-app-request.js";

interface ServiceHostOptions {
  paths: DaemonPaths;
  ownsService(): Promise<boolean>;
  observeInstalled(app: string): Promise<void>;
}

/** Attach once to a daemon generation. Only authenticated parent IPC may supply a Manager caller. */
export function serviceAgentAppHost(opts: ServiceHostOptions) {
  return createAgentAppRequest({
    async list() {
      const owned = await opts.ownsService();
      // Do not run maker probes in an unverifiable daemon generation.
      if (!owned) return { apps: [], management: "unrecorded-service" };
      const result = await legacyAgentAppRequest({ op: "agent-apps" }, "service", () => {});
      if (!("apps" in result)) throw new Error("Cotal could not read agent apps.");
      return result;
    },
    install(app, stage, signal) {
      return withAppMutation(opts.paths, async () => {
        signal.throwIfAborted();
        if (!await opts.ownsService()) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "Cotal couldn’t confirm the background service.");
        const result = await legacyAgentAppRequest({ op: "agent-app-install", name: app }, "service", () => {}, { stage, signal, officialOnly: true });
        if (!("app" in result)) throw new Error("Cotal could not confirm the installation.");
        // The local install result is verified independently from Manager observation.
        try { await opts.observeInstalled(result.app.name); } catch { /* a fresh list can retry observation */ }
        return result;
      });
    },
  });
}
