/**
 * How a file is sent, and how a share of one is ended. Cotal's own file tools run this for a file of the workspace.
 * A hosted service has no workspace: its own tools (gateway-host-tools) call {@link sendFile} and {@link endFileShare}
 * with bytes they hold themselves, so both keep one order, one set of checks and one wording.
 */
import {
  assertValidChannel, checkLiveChannelPost, confirmAttach, giveArtifact, isConcreteChannel, OfflineAddressChanged, putArtifact, ShareUnconfirmed, unshareArtifact,
  type ArtifactsCaller, type ArtifactSource, type Part,
} from "@cotal-ai/core";
import type { MeshAgent } from "./agent.js";
import { hasPluginRoot, ROUTING_UNKNOWN } from "./agent-channels.js";
import { PeerStartedAgain } from "./agent-messaging.js";
import { logicPortOf } from "./agent-port-held.js";
import { channelAccessNotice, outsideChannelAccess } from "./channel-access.js";
import type { AgentConfig } from "./config.js";
import { shownParticipant } from "./framing.js";
import { sessionUsesMediatedArtifacts } from "./session-capabilities.js";
import { awayNotice, err, type ToolResult } from "./tool-specs-shared.js";

/** Who sends: one connection's agent, on its own credential. */
export interface FileSender { readonly agent: MeshAgent; readonly config: AgentConfig }
/** Where a file goes: a channel, or one peer by its name or instance id, as for `cotal_dm`. */
export type FileTarget = { readonly channel: string; readonly to?: undefined } | { readonly to: string; readonly channel?: undefined };
/** What the message says beside the file. */
export interface FileMessage { readonly name: string; readonly mediaType: string; readonly text?: string | undefined }
/** The tools an answer names: the one that sent, the one that ends a share, and the one that asks the person for a
 *  right, where the agent has such a tool. */
export interface FileToolNames { readonly send: string; readonly unshare: string; readonly ask?: string }

/** What a host's own tool answers with. It is a `GatewayHostToolResult`, written out here because the file tools also
 *  load this module and must not load the gateway with it. */
export interface FileAnswer { readonly content: readonly [{ readonly type: "text"; readonly text: string }]; readonly isError?: boolean }

/** An open file, which the flow closes when the bytes are up or the send failed. */
export interface OpenFile extends ArtifactSource { close(): Promise<void> }

/** The artifacts calls of a file tool, on the agent's own credential. */
export function artifactsCaller(agent: MeshAgent, space: string): ArtifactsCaller {
  if (sessionUsesMediatedArtifacts(agent)) {
    const { invokeService, invokeLiveArtifact } = logicPortOf(agent).call;
    return { space, mediatedArtifacts: true, invokeService, invokeLiveArtifact };
  }
  return { space, invokeService: (endpoint, command, args, opts) => agent.invokeEndpoint(endpoint, command, args, opts) };
}

/** Send one peer a file: upload it once the peer is known, share it with the peer as it runs now, then send the
 *  message that names the share. The share gives access by itself, so a message that did not go out is
 *  reported beside a share that stands or may stand, with the `ref` that ends it. */
async function sendToPeer(agent: MeshAgent, endpoint: ArtifactsCaller, to: string, text: string | undefined, file: ArtifactSource, as: { name: string; mediaType: string }, tools: FileToolNames): Promise<ToolResult> {
  let shared: { digest: string; ref: string; expiresAt: number } | undefined;
  try {
    const { recipient, recipientStatusAtSend } = await agent.dm(to, text ?? "", { parts: async (peer) => {
      const { part, expiresAt } = await giveArtifact(endpoint, file, as, peer);
      shared = { digest: part.digest, ref: part.ref, expiresAt };
      return [...(text === undefined ? [] : [{ kind: "text" as const, text }]), part];
    } });
    const { digest, ref, expiresAt } = shared!;
    const who = shownParticipant(recipient.name, recipient.id), notice = awayNotice(who, recipientStatusAtSend);
    return { text: `Sent ${digest} to ${who} (ref ${ref}, until ${new Date(expiresAt).toISOString()}).${notice}`,
      structured: { to: recipient.id, digest, ref, expiresAt, ...(notice ? { notice: notice.trim() } : {}) } };
  } catch (e) {
    const why = (e as Error).message;
    if (e instanceof ShareUnconfirmed) {
      const { digest, ref } = e.share;
      return { ...err(`${tools.send}: no message was sent, and it is not known whether ${digest} was shared with ${to} (ref ${ref}). End that share with ${tools.unshare}; if it says that nothing is shared with you under the ref, it found no share of yours at that moment, and one still being made can complete after it. Sending the file again makes a new share: ${why}`), structured: { digest, ref } };
    }
    if (shared === undefined) return err(`${tools.send}: no message was sent: ${why}`);
    if (e instanceof OfflineAddressChanged)
      return { ...err(`Shared ${shared.digest} with ${to} (ref ${shared.ref}), but no message was sent. The share stands. End it with ${tools.unshare}. Sending the file again makes a new share: ${why}`), structured: shared };
    if (e instanceof PeerStartedAgain)
      return { ...err(`Shared ${shared.digest} with ${to} (ref ${shared.ref}), but no message was sent. The share stands, for the run that ended. End it with ${tools.unshare}. Sending the file again makes a new share for the run that is up now: ${why}`), structured: shared };
    return { ...err(`Shared ${shared.digest} with ${to} (ref ${shared.ref}), but the direct message has no receipt, so ${to} may have it. The share stands. End it with ${tools.unshare}, or ask ${to} before you send again, which makes a new share and another message: ${why}`), structured: shared };
  }
}

/** Send the file that `open` opens, after the first check of the target. The answer says how far it came: before a
 *  receipt it never says that nothing was sent when that is not known. */
export async function sendFrom({ agent, config }: FileSender, open: () => Promise<OpenFile>, target: FileTarget, { text, name, mediaType }: FileMessage, tools: FileToolNames, signal?: AbortSignal): Promise<ToolResult> {
  const { channel, to } = target, endpoint = artifactsCaller(agent, config.space);
  // An agent fills these in, so both or neither can arrive in spite of the type. A file for one peer must not go to a channel.
  if ((channel === undefined) === (to === undefined)) return err(`${tools.send}: give exactly one of channel and to; nothing was sent`);
  let upload: Awaited<ReturnType<typeof putArtifact>>;
  let file: OpenFile | undefined;
  try {
    const checkPost = async (channel: string) => {
      const access = await agent.settledChannelAccess();
      if (hasPluginRoot(channel) && access.state !== "open") {
        const route = logicPortOf(agent).read.channelRoutingMode();
        if (route === undefined) throw new Error(ROUTING_UNKNOWN);
        if (route === "isolated") throw new Error("attachments must be posted to chat channels");
      }
      if (access.canPost(channel)) return;
      const mediated = endpoint.mediatedArtifacts === true;
      if (mediated && await checkLiveChannelPost(logicPortOf(agent).call, channel, signal).catch(() => false)) return;
      const ask = mediated && tools.ask ? ` Ask for the post right on #${channel} with ${tools.ask}, or ask your signed-in owner.` : "";
      throw new Error(`you may not post to #${channel}: ${outsideChannelAccess("post", access)}.${channelAccessNotice(access)}${ask}`);
    };
    if (channel !== undefined) {
      assertValidChannel(channel);
      if (!isConcreteChannel(channel)) throw new Error("choose one concrete channel to post to");
      await checkPost(channel);
    }
    file = await open();
    if (channel === undefined) {
      await agent.whenConnected();
      return await sendToPeer(agent, endpoint, to, text, file, { name, mediaType }, tools);
    }
    await checkPost(channel);
    upload = await putArtifact(endpoint, file, { name, mediaType });
  } catch (e) {
    return err(`${tools.send}: no post attempted: ${(e as Error).message}`);
  } finally {
    // The file was only read, so a failed close must not take the place of the reply.
    await file?.close().catch(() => {});
  }

  const { digest, size } = upload;
  const parts: Part[] = [{ kind: "artifact", name, mediaType, digest, size }];
  if (text !== undefined) parts.unshift({ kind: "text", text });
  let seq: number;
  try { seq = await agent.sendChatParts(channel, text ?? "", parts); }
  catch (e) {
    return err(`Uploaded ${digest}, but did not get a post receipt for #${channel}. Check the channel before sending again: ${(e as Error).message}`);
  }

  const receipt = { digest, channel, seq };
  try { await confirmAttach(endpoint, receipt); }
  catch (e) {
    return { ...err(`Posted ${digest} to #${channel} at seq ${seq}. Do not send it again, that would create another post. Attachment confirmation failed: ${(e as Error).message}`), structured: receipt };
  }
  return { text: `Attached ${digest} to #${channel} at seq ${seq}.`, structured: receipt };
}

/** End the share `ref` of `digest`, for either of its two ends. `tool` is the name an error starts with. */
export async function endShare({ agent, config }: FileSender, share: { digest: string; ref: string }, tool: string): Promise<ToolResult> {
  const { digest, ref } = share;
  try { await unshareArtifact(artifactsCaller(agent, config.space), { digest, ref }); }
  catch (e) { return err(`${tool}: ${(e as Error).message}`); }
  return { text: `Ended the share of ${digest} (ref ${ref}).`, structured: { digest, ref } };
}

const answer = ({ text, isError }: ToolResult): FileAnswer => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });

/** Send a file for a host's own tool, as the connection's agent. `file` is read at least twice, first for its digest,
 *  and again if the upload has to be repeated. What it throws is not shown, because it can name a private address.
 *  `signal` ends the send while the file is read. A message that is going out by then is not taken back, and the
 *  answer says what is known of it. */
export async function sendFile(from: FileSender, file: ArtifactSource, target: FileTarget, message: FileMessage, tools: FileToolNames, signal?: AbortSignal): Promise<FileAnswer> {
  const read = async (offset: number, length: number): Promise<Uint8Array> => {
    if (signal?.aborted) throw new Error("the call was stopped while the file was read");
    try { return await file.read(offset, length); }
    catch { throw new Error("the file could not be read"); }
  };
  return answer(await sendFrom(from, async () => ({ size: file.size, read, close: async () => {} }), target, message, tools, signal));
}

/** End a share for a host's own tool, as the connection's agent. `tool` is that tool's name. */
export async function endFileShare(from: FileSender, share: { digest: string; ref: string }, tool: string): Promise<FileAnswer> {
  return answer(await endShare(from, share, tool));
}
