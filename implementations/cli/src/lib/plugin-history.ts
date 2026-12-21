import { readPluginMaintenanceState } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import type { NatsConnection } from "@nats-io/transport-node";

/** Switch-off retains the history stream. A stray stream in a never-enabled space must still
 * fail inventory checks. Only the protected maintenance record distinguishes these cases. */
export async function pluginHistoryState(nc: NatsConnection, space: string, options: { acceptEnabled?: boolean } = {}): Promise<"none" | "retained" | "enabled"> {
  const { state } = await readPluginMaintenanceState(nc, space, options);
  return state.enabled ? "enabled" : state.epoch > 0 ? "retained" : "none";
}

/** Why a storage command refuses a space over its plugin channels. */
export type PluginChannelRefusalReason = "plugin-channels-registry-backup" | "plugin-channels-limit-read" |
  "plugin-channels-restore-artifact" | "plugin-channels-restore-destination";

export function pluginChannelRefusal(reason: PluginChannelRefusalReason, space: string, message: string, remedy: string): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", message, { target: { space, reason }, remedy });
}

/** Restore does not support plugin channels yet, whether the backup brings them or the preserved
 *  store it would replace has them switched on. */
export function pluginRestoreRefusal(cause: "backup history" | "backup switched on" | "preserved store switched on", space: string): CommandFailure {
  if (cause === "preserved store switched on") return pluginChannelRefusal("plugin-channels-restore-destination", space,
    "restore does not support a space whose preserved store has plugin channels switched on; nothing was restored",
    "keep the preserved store, and run cotal up to start it again");
  return pluginChannelRefusal("plugin-channels-restore-artifact", space,
    cause === "backup history"
      ? "restore does not support plugin channel history yet, and this backup carries it; nothing was restored"
      : "restore does not support switched-on plugin channels yet, and this backup records them as on; nothing was restored",
    "keep this backup and the store it was taken from; only a backup without plugin channels can be restored");
}
