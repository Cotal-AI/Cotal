import { ChannelRegistryReadRefusedError, readPluginChannelRouteProjection, readPluginMaintenanceState } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import type { NatsConnection } from "@nats-io/transport-node";

/** Switch-off retains the history stream. A stray stream in a never-enabled space must still
 * fail inventory checks. Only the protected maintenance record distinguishes these cases. */
export async function pluginHistoryState(nc: NatsConnection, space: string, options: { acceptEnabled?: boolean } = {}): Promise<"none" | "retained" | "enabled"> {
  const { state } = await readPluginMaintenanceState(nc, space, options);
  return state.enabled ? "enabled" : state.epoch > 0 ? "retained" : "none";
}

/** What keeps the two switch records from both reading as off: what a record says or why the client
 *  record could not be read, or the subject of a read of it that the broker refused. */
type PluginSwitchObjection = { readonly record: string } | { readonly refusedRead: string };

/** Undefined when the server record is not enabled and the channel registry's client record is absent
 *  or off. Epochs are not compared. The client record is absent only when the broker answers that the
 *  key holds no message: a missing registry stream, or any other failed read of it, is never taken as
 *  off. The server record is read as {@link pluginHistoryState} reads it: with the records store
 *  missing and no other objection, this check reads it as off, and `backup create` then refuses on
 *  its inventory check before anything is published. */
export async function pluginSwitchObjection(nc: NatsConnection, space: string): Promise<PluginSwitchObjection | undefined> {
  if (await pluginHistoryState(nc, space, { acceptEnabled: true }) === "enabled") return { record: "the server record says plugin channels are on" };
  try {
    return (await readPluginChannelRouteProjection(nc, space)).enabled ? { record: "the client record says plugin channels are on" } : undefined;
  } catch (error) {
    if (error instanceof ChannelRegistryReadRefusedError) return { refusedRead: error.subject };
    return { record: `the client record could not be read: ${(error as Error).message}` };
  }
}

/** Why a storage command refuses a space over its plugin channels. */
type PluginChannelRefusalReason = "plugin-channels-registry-backup" | "plugin-channels-limit-read" |
  "plugin-channels-restore-artifact" | "plugin-channels-restore-destination";

export function pluginChannelRefusal(reason: PluginChannelRefusalReason, space: string, message: string, remedy: string): CommandFailure {
  return new CommandFailure("refused", "UNSUPPORTED", message, { target: { space, reason }, remedy });
}

/** Restore does not support plugin channels yet, whether the backup brings them or the preserved
 *  store it would replace has them switched on. */
export function pluginRestoreRefusal(cause: "backup history" | "preserved store switched on", space: string): CommandFailure {
  if (cause === "preserved store switched on") return pluginChannelRefusal("plugin-channels-restore-destination", space,
    "restore does not support a space whose preserved store has plugin channels switched on; nothing was restored",
    "keep the preserved store, and run `cotal up` to start it again");
  return pluginChannelRefusal("plugin-channels-restore-artifact", space,
    "restore does not support plugin channel history yet, and this backup carries it; nothing was restored",
    "keep this backup and the store it was taken from; this release cannot restore it");
}

/** The refusal of a registry-only backup, or of a restored store, for a {@link pluginSwitchObjection}.
 *  The registry holds the client record and not the server one, so restoring it alone brings the
 *  client record back without the server record. A refused read says nothing about what the client
 *  record holds, so its words name only the login and the subject. */
export function pluginSwitchRefusal(command: "backup" | "restore", space: string, objection: PluginSwitchObjection): CommandFailure {
  const reason = command === "backup" ? "plugin-channels-registry-backup" : "plugin-channels-restore-artifact";
  const outcome = command === "backup" ? "no backup was published" : "nothing was restored";
  if ("refusedRead" in objection) return pluginChannelRefusal(reason, space,
    `the plugin-state maintenance login was refused the read of the plugin channel client record (${objection.refusedRead}); ${outcome}`,
    "report this with the subject named: the command needs that read to check the plugin channel switch");
  if (command === "backup") return pluginChannelRefusal(reason, space,
    `backup create --only registry needs both plugin channel switch records to read as off, and ${objection.record}; a restore of the registry alone would carry the client record without the server record`,
    "run backup create again without --only registry to take a full backup; this release does not restore a full backup that carries plugin history or whose switch records do not both read as off");
  return pluginChannelRefusal(reason, space,
    `restore needs both plugin channel switch records of the restored store to read as off, and ${objection.record}; ${outcome}`,
    "keep this backup and the store it was taken from; a restore goes ahead only when both records of the restored store read as off");
}
