import { DEFAULT_SERVER, EpEnvelopeError, mintCreds, rejectionText, withLegacyPluginChannelDeny, type Identity, type IssuedSubjectPermissions, type MintOpts, type SpaceAuth } from "@cotal-ai/core";
import { readScopedPluginChannelState, type ScopedPluginChannelState } from "@cotal-ai/workspace";

/** The plugin channel mode one operation checks and mints with. `record` is what the leader
 *  answered. It is absent where this manager holds no signer and so mints nothing. */
export interface ChannelMode {
  readonly enabled: boolean;
  readonly record?: ScopedPluginChannelState;
}

/** A fresh read for one new issuance. A failed read is a refusal, never a space with the mode off. */
export async function readChannelMode(space: string, servers: string | undefined, auth: SpaceAuth | undefined): Promise<ChannelMode | { readonly refusal: string }> {
  if (!auth) return { enabled: false };
  try {
    const record = await readScopedPluginChannelState({ space, servers: servers ?? DEFAULT_SERVER, auth });
    return { enabled: record.state.enabled, record };
  } catch (error) {
    return { refusal: rejectionText(error) };
  }
}

/** A run-mediator credential for one new mint or re-sign, in the shape the record asks for now. It
 *  throws, and mints nothing, when the record cannot be read. */
export async function mintRunMediatorCreds(
  space: string, servers: string | undefined, auth: SpaceAuth, identity: Identity, runMediator: NonNullable<MintOpts["runMediator"]>,
): Promise<string> {
  const channelMode = await readChannelMode(space, servers, auth);
  if ("refusal" in channelMode) throw new EpEnvelopeError("unavailable", channelMode.refusal);
  return mintCreds(auth, identity, "run-mediator", { runMediator, pluginChannelsEnabled: channelMode.enabled });
}

/** Whether a generation was issued with plugin channels on, from the deny rows its evidence records.
 *  This picks the shape a renewal mints; the ledger's confirmation of the whole ceiling proves it. */
export function issuedWithPluginChannels(space: string, permissions: IssuedSubjectPermissions): boolean {
  const canonical = withLegacyPluginChannelDeny(space, { pub: { allow: [">"] }, sub: { allow: [">"] } }, true) as { pub: { deny: string[] }; sub: { deny: string[] } };
  const present = [
    ...canonical.pub.deny.map((row) => permissions.publish.deny.includes(row)),
    ...canonical.sub.deny.map((row) => permissions.subscribe.deny.includes(row)),
  ];
  if (present.every(Boolean)) return true;
  if (!present.some(Boolean)) return false;
  throw new Error("the issued evidence carries only part of the plugin channel deny rows, so the generation's original ceiling cannot be established");
}
