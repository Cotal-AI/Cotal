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
export type PluginChannelRefusalReason = "plugin-channels-registry-backup" | "plugin-channels-limit-read";

export function pluginChannelRefusal(reason: PluginChannelRefusalReason, space: string, message: string, remedy: string): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", message, { target: { space, reason }, remedy });
}
