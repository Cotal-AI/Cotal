import { clearDisplayLabels, displayLabelBucket, displayLabelCaller, DISPLAY_LABEL_PURGE_SCOPE, EpEnvelopeError, issuedPermitsSubject,
  openDisplayLabelBucket, preflightDisplayLabelPurge, readDisplayLabels, type EpServeContext, type IssuedCaller } from "@cotal-ai/core";
import { Kvm } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import { assertLabelsOn, labelRequestCaller, resolveDisplayLabelCaller, type DisplayLabelAuthorityDeps } from "./display-label-authority.js";
import { channelExists, labelChannelNotFound, labelReadFailure } from "./display-label-list.js";
import { findActorUnified } from "./ledger.js";

const message = "You are not authorized to purge that channel.";
type Outcome = "not-executed" | "executed" | "unknown";

function assertPurgeGrant(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller, outcome: Outcome) {
  try {
    deps.refuse();
    const row = findActorUnified(deps.dir, caller.owner, caller.actor);
    if (row?.kind === "interactive" && row.lifecycleUid === caller.uid && row.scope.includes(DISPLAY_LABEL_PURGE_SCOPE)) return;
  } catch {
    throw new EpEnvelopeError("unavailable", "Channel purge authority could not be checked.", undefined, outcome);
  }
  throw new EpEnvelopeError("permission-denied", message, undefined, outcome);
}

async function authorizePurge(deps: DisplayLabelAuthorityDeps, ctx: EpServeContext, caller: IssuedCaller, outcome: Outcome) {
  const permissions = await resolveDisplayLabelCaller(deps, caller).catch(error => {
    if (error instanceof EpEnvelopeError && error.code === "permission-denied")
      throw new EpEnvelopeError("permission-denied", message, undefined, outcome);
    throw new EpEnvelopeError("unavailable", "Channel purge authority could not be checked.", undefined, outcome);
  });
  if (!permissions || !ctx.requestSubject || !issuedPermitsSubject(permissions.publish, ctx.requestSubject))
    throw new EpEnvelopeError("permission-denied", message, undefined, outcome);
  assertPurgeGrant(deps, caller, outcome);
}

export function labelPurgeHandler(deps: DisplayLabelAuthorityDeps, nc: NatsConnection) {
  return async (ctx: EpServeContext) => {
    const caller = labelRequestCaller(ctx, message);
    const { channel } = ctx.request.args as { channel: string };
    const { beforeReply, replyFits } = ctx;
    if (!beforeReply || !replyFits?.({ channel, result: "restored-empty" }, 16_384))
      throw new EpEnvelopeError("resource-exhausted", "The display label reply would exceed the broker limit.", undefined, "not-executed");
    const authorize = (outcome: Outcome) => authorizePurge(deps, ctx, caller, outcome);
    await authorize("not-executed");
    let failure: unknown;
    let outcome: Outcome = "executed";
    let result: "cleared" | "restored-empty" | "lost" = "cleared";
    try {
      assertLabelsOn(deps);
      const state = await preflightDisplayLabelPurge(nc, deps.space, channel);
      const row = state === "absent" ? undefined : await new Kvm(nc).open(displayLabelBucket(deps.space), { allow_direct: false })
        .then(kv => readDisplayLabels({ kv }, deps.space, channel)).catch(() => { throw labelReadFailure(); });
      if (typeof row !== "string" && (row?.revision ?? 0) === 0 && !await channelExists(deps.records, deps.space, channel).catch(() => { throw labelReadFailure(); }))
        throw labelChannelNotFound();
      if (state === "restored-empty" || state === "lost") {
        outcome = "not-executed";
        result = state;
      } else {
        await authorize("not-executed");
        const store = await openDisplayLabelBucket(nc, deps.space, true).catch(() => { throw labelReadFailure(); });
        await clearDisplayLabels(store, deps.space, channel, false, { ...displayLabelCaller(caller), kind: "person" }, () => authorize("not-executed"));
      }
    } catch (error) {
      if (!(error instanceof EpEnvelopeError)) throw error;
      failure = error;
      outcome = error.outcome ?? "unknown";
    }
    beforeReply(async () => {
      await authorize(outcome);
      return () => {
        assertPurgeGrant(deps, caller, outcome);
        if (failure !== undefined) throw failure;
      };
    });
    return { channel, result };
  };
}
