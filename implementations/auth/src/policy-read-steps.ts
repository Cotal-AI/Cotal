import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { assertInboxConnId, assertLifecycleToken, assertValidOwnerToken, chatHistDurable, chatStream, dlvStream, dlvSubject,
  isConsumerNotFound, isStreamNotFound, pluginChannelStream, token } from "@cotal-ai/core";
import { openAuthorityClient, type AuthorityClientOpts } from "./authority-client.js";
import type { ServiceKeys } from "./store.js";

export type ReadTarget = { readonly owner: string; readonly actor: string; readonly lifecycleUid: string };
export type ReadRemoval = {
  /** Delete the lifecycle's history reader on both channel streams and verify their absence. */
  readers(target: ReadTarget): Promise<void>;
  /** The last sequence of the space's handoff stream. */
  handoffEnd(target: ReadTarget): Promise<number>;
  /** Remove this lifecycle's copies through `last` and count all its remaining copies. */
  dropCopies(target: ReadTarget, last: number): Promise<number>;
};

function coordinates(space: string, { owner, actor, lifecycleUid }: ReadTarget) {
  if (!space || token(space) !== space) throw new Error("read removal requires a canonical space");
  const subject = dlvSubject(space, assertValidOwnerToken(owner), assertValidOwnerToken(actor), assertLifecycleToken(lifecycleUid));
  return { subject, reader: chatHistDurable(owner, actor, lifecycleUid), handoff: dlvStream(space), chat: chatStream(space), plugin: pluginChannelStream(space) };
}

export function readRemovalGrants(space: string, connId: string, target: ReadTarget): { publish: string[]; subscribe: string[] } {
  const { reader, handoff, chat, plugin } = coordinates(space, target);
  return {
    publish: ["$JS.API.INFO", ...[chat, plugin].flatMap(stream => [
      `$JS.API.CONSUMER.DELETE.${stream}.${reader}`, `$JS.API.CONSUMER.INFO.${stream}.${reader}`,
    ]), `$JS.API.STREAM.INFO.${handoff}`, `$JS.API.STREAM.PURGE.${handoff}`],
    subscribe: [`_INBOX_${assertInboxConnId(connId)}.>`],
  };
}

async function removeReader(jsm: JetStreamManager, stream: string, reader: string, optionalStream = false) {
  const absent = (error: unknown) => isConsumerNotFound(error) || optionalStream && isStreamNotFound(error);
  try { await jsm.consumers.info(stream, reader); }
  catch (error) { if (absent(error)) return; throw error; }
  try { if (!await jsm.consumers.delete(stream, reader)) throw new Error("history reader deletion unproved"); }
  catch (error) { if (!absent(error)) throw error; }
  try { await jsm.consumers.info(stream, reader); }
  catch (error) { if (absent(error)) return; throw error; }
  throw new Error("history reader still present after deletion");
}

/** The broker cannot bind purge permission to a subject, so this code supplies a concrete lifecycle filter on every purge. */
export function makeReadRemoval(opts: { space: string; server: string; dataAccount: ServiceKeys["dataAccount"];
  onConnection?: AuthorityClientOpts["onConnection"]; log: (line: string) => void }): ReadRemoval {
  async function withClient<T>(target: ReadTarget, action: (jsm: JetStreamManager, at: ReturnType<typeof coordinates>) => Promise<T>): Promise<T> {
    const pinned = { ...target }, at = coordinates(opts.space, pinned);
    const client = await openAuthorityClient({ ...opts, label: `cotal:policy-read-removal:${opts.space}`, noReconnect: true,
      connectTimeoutMs: 3_000, grants: connId => readRemovalGrants(opts.space, connId, pinned) });
    try { return await action(await jetstreamManager(client.nc, { timeout: 3_000 }), at); }
    finally { await client.close(); }
  }
  return {
    readers: target => withClient(target, async (jsm, at) => {
      await removeReader(jsm, at.chat, at.reader);
      await removeReader(jsm, at.plugin, at.reader, true);
    }),
    handoffEnd: target => withClient(target, async (jsm, at) => {
      const { state } = await jsm.streams.info(at.handoff);
      if (!Number.isSafeInteger(state.last_seq) || state.last_seq < 0 || state.last_seq === Number.MAX_SAFE_INTEGER)
        throw new Error("handoff sequence unproved");
      return state.last_seq;
    }),
    dropCopies: async (target, last) => {
      if (!Number.isSafeInteger(last) || last < 0 || last === Number.MAX_SAFE_INTEGER) throw new Error("invalid handoff cutoff");
      return withClient(target, async (jsm, at) => {
        const reply = await jsm.streams.purge(at.handoff, { filter: at.subject, seq: last + 1 });
        if (reply.success !== true) throw new Error("handoff purge unproved");
        const { state } = await jsm.streams.info(at.handoff, { subjects_filter: at.subject });
        const remaining = state.subjects?.[at.subject] ?? 0;
        if (!Number.isSafeInteger(remaining) || remaining < 0) throw new Error("handoff count unproved");
        return remaining;
      });
    },
  };
}
