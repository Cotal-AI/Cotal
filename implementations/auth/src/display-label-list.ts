import { channelBucket, channelInAllow, chatStream, chatSubject, decodeChannelEntry, displayLabelChannel, DISPLAY_LABEL_BATCH_LIMIT,
  DISPLAY_LABEL_BATCH_LIMIT_DETAIL, DISPLAY_LABEL_READ_FAILED_DETAIL, EpEnvelopeError, isJetStreamMissing, isPrincipalOwnerToken, isStreamNotFound,
  parseSubject, subjectMatches, TAGS_CAPABILITY, type EpServeContext, type IssuedCaller } from "@cotal-ai/core";
import { JetStreamApiCodes, type JetStreamManager } from "@nats-io/jetstream";
import { assertLabelsOn, labelPermissionDenied, labelRequestCaller, readDisplayLabelAuthority, type DisplayLabelAuthorityDeps } from "./display-label-authority.js";
import type { openDisplayLabels } from "./display-labels.js";
import { findActorUnified } from "./ledger.js";
import { captureGrantOccurrence } from "./managed-parent-admission.js";
import { isIndependentDelegationRoot } from "./managed-parent-edge.js";

type Store = Awaited<ReturnType<typeof openDisplayLabels>>;
type LabelRow = { channel: string; labelVersion: number; labels: string[] };

export async function channelExists(jsm: JetStreamManager, space: string, channel: string): Promise<boolean> {
  const bucket = channelBucket(space);
  try {
    const entry = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${channel}` });
    const op = entry?.header?.get("KV-Operation");
    if (entry && !op) {
      try {
        decodeChannelEntry({ key: channel, json: () => entry.json() });
        return true;
      } catch { /* Corrupt cards do not make a channel discoverable. */ }
    }
  } catch (error) {
    if (!isJetStreamMissing(error, JetStreamApiCodes.NoMessageFound) && !isStreamNotFound(error)) throw error;
  }
  try {
    const filter = chatSubject(space, "*", "*", channel);
    const { state } = await jsm.streams.info(chatStream(space), { subjects_filter: filter });
    return Object.entries(state.subjects ?? {}).some(([subject, count]) => {
      const parsed = parseSubject(subject);
      return count > 0 && subjectMatches(filter, subject) && parsed?.kind === "chat" &&
        parsed.rest === channel && isPrincipalOwnerToken(parsed.owner);
    });
  } catch (error) {
    if (isStreamNotFound(error)) return false;
    throw error;
  }
}

export function labelChannelNotFound(): EpEnvelopeError {
  return new EpEnvelopeError("not-found", "That channel does not exist.", undefined, "not-executed");
}

export function labelReadFailure(): EpEnvelopeError {
  return new EpEnvelopeError("unavailable", "The display label state could not be read.", [{ kind: DISPLAY_LABEL_READ_FAILED_DETAIL }], "not-executed");
}

function denied(): EpEnvelopeError {
  return new EpEnvelopeError("permission-denied", labelPermissionDenied, undefined, "not-executed");
}

async function mayRead(deps: DisplayLabelAuthorityDeps, ctx: EpServeContext, caller: IssuedCaller, channel: string, seen?: { pluginChannelsEnabled?: boolean }): Promise<boolean> {
  const access = await readDisplayLabelAuthority(deps, caller, { subject: ctx.requestSubject, channel }).catch(error => {
    if (error instanceof EpEnvelopeError && error.code === "permission-denied") throw denied();
    throw new EpEnvelopeError("unavailable", "Display label authority could not be checked.", undefined, "not-executed");
  });
  if (!access.authenticated || !access.tags) throw denied();
  if (access.read !== null) assertLabelsOn(deps);
  if (seen && access.read !== null) seen.pluginChannelsEnabled = access.read.pluginChannelsEnabled;
  return access.read !== null && access.read.lifecycleUid === caller.uid &&
    channelInAllow(access.read.current, channel, access.read.pluginChannelsEnabled) &&
    channelInAllow(access.read.issued, channel, access.read.pluginChannelsEnabled);
}

function assertReadAtRelease(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller, channels: readonly string[], pluginChannelsEnabled: boolean | undefined) {
  try {
    deps.refuse();
    const current = findActorUnified(deps.dir, caller.owner, caller.actor);
    if (current?.lifecycleUid !== caller.uid || !current.scope.includes(TAGS_CAPABILITY) ||
      !isIndependentDelegationRoot(current) || !captureGrantOccurrence(deps.dir, caller) ||
      !channels.every(name => channelInAllow(current.allowSubscribe, name, pluginChannelsEnabled))) throw denied();
  } catch (error) {
    if (error instanceof EpEnvelopeError && error.code === "permission-denied") throw denied();
    throw new EpEnvelopeError("unavailable", "Display label authority could not be checked.", undefined, "not-executed");
  }
}

async function listRow(deps: DisplayLabelAuthorityDeps, store: Store, channel: string, inspect: Store["inspect"]): Promise<LabelRow | undefined> {
  try {
    if (!await channelExists(deps.records, deps.space, channel)) return undefined;
    const row = await store.read(channel, inspect());
    if (typeof row !== "string") return { channel, labelVersion: row.version, labels: row.labels };
  } catch { /* Dependency errors must not carry a channel name or store diagnostic. */ }
  throw labelReadFailure();
}

export function labelListHandler(deps: DisplayLabelAuthorityDeps, store: Store, many: boolean) {
  return async (ctx: EpServeContext) => {
    const { channel, channels } = ctx.request.args as { channel: string; channels: string[] };
    const names = many ? channels : [channel];
    if (!names.length || names.length > DISPLAY_LABEL_BATCH_LIMIT || new Set(names).size !== names.length ||
      names.some(name => displayLabelChannel({ kind: "channel", channel: name }) === undefined))
      throw new EpEnvelopeError("bad-request", "Display labels require unique concrete channel names.", undefined, "not-executed");
    const caller = labelRequestCaller(ctx);
    const rows: LabelRow[] = [];
    const readable: string[] = [];
    let failed: { channel: string; error: unknown } | undefined;
    let storeFailure: EpEnvelopeError | undefined;
    let restore;
    let inspection: ReturnType<Store["inspect"]> | undefined;
    const inspect = () => inspection ??= store.inspect();
    // The first authority lookup also proves the global caller and tags before any discovery.
    for (const name of names) {
      if (await mayRead(deps, ctx, caller, name)) readable.push(name);
      else if (!many) throw denied();
    }
    const { beforeReply, replyFits } = ctx;
    if (!beforeReply || !replyFits) throw new EpEnvelopeError("unavailable", "Display label reply checks are unavailable.", undefined, "not-executed");
    // A batch needs the store's state whatever the names are, so a broken store is one refusal that names no channel.
    if (many) {
      try { restore = (await inspect())?.restore; }
      catch { storeFailure = labelReadFailure(); }
    }
    for (const name of storeFailure ? [] : readable) {
      try {
        const row = await listRow(deps, store, name, inspect);
        if (row) rows.push(row);
      } catch (error) { failed = { channel: name, error }; break; }
    }
    if (!many && rows.length) restore = (await inspect())?.restore;
    const data = many ? { channels: rows, ...(restore && { restore }) } : rows[0] && { ...rows[0], ...(restore && { restore }) };
    // Size and dependency refusals use the same release check as successful reads.
    beforeReply(async () => {
      const releaseNames = many ? rows.map(row => row.channel) : [channel];
      if (many && failed) releaseNames.push(failed.channel);
      const seen: { pluginChannelsEnabled?: boolean } = {};
      const checked = await Promise.all((releaseNames.length ? releaseNames : [names[0]!]).map(name => mayRead(deps, ctx, caller, name, seen)));
      if (releaseNames.length && checked.includes(false)) throw denied();
      return () => {
        // An earlier native check can finish while a later check is still pending. Prove the
        // whole live ledger again in the publish turn, including for a size or read refusal.
        assertReadAtRelease(deps, caller, releaseNames, seen.pluginChannelsEnabled);
        if (storeFailure) throw storeFailure;
        if (failed) throw failed.error;
        if (!data) throw labelChannelNotFound();
        if (!replyFits(data, many ? Number.MAX_SAFE_INTEGER : 16_384))
          throw new EpEnvelopeError("resource-exhausted", many ? "The display label batch would exceed the broker limit. Ask for fewer channels."
            : "The display label reply would exceed the broker limit.", many ? [{ kind: DISPLAY_LABEL_BATCH_LIMIT_DETAIL }] : undefined, "not-executed");
      };
    });
    return data ?? { channel, labelVersion: 0, labels: [] };
  };
}
