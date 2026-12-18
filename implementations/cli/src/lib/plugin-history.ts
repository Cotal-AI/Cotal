import { readPluginMaintenanceState } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";

/** Switch-off retains the history stream. A stray stream in a never-enabled space must still
 * fail inventory checks. Only the protected maintenance record distinguishes these cases. */
export async function pluginHistoryState(nc: NatsConnection, space: string): Promise<"none" | "retained" | "enabled"> {
  const { state } = await readPluginMaintenanceState(nc, space);
  return state.enabled ? "enabled" : state.epoch > 0 ? "retained" : "none";
}
