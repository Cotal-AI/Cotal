import { clearDisplayLabels, displayLabelCaller, DISPLAY_LABEL_PURGE_RECEIPT, DISPLAY_LABEL_PURGE_SCOPE, EpEnvelopeError, issuedPermitsSubject,
  openDisplayLabelBucket, preflightDisplayLabelPurge, type EpServeContext, type IssuedCaller } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
import { labelRequestCaller, resolveDisplayLabelCaller, type DisplayLabelAuthorityDeps } from "./display-label-authority.js";
import { labelReadFailure } from "./display-label-list.js";
import { withManagedGrantTransaction } from "./ledger.js";

const message = "You are not authorized to purge that channel.";
type Outcome = "not-executed" | "executed" | "unknown";

function assertPurgeGrant(deps: DisplayLabelAuthorityDeps, caller: IssuedCaller, outcome: Outcome) {
  try {
    deps.refuse();
    const allowed = withManagedGrantTransaction(deps.dir, ({ read }) => {
      const row = read(caller.owner, caller.actor);
      return row?.kind === "interactive" && row.lifecycleUid === caller.uid && row.scope.includes(DISPLAY_LABEL_PURGE_SCOPE);
    });
    if (allowed) return;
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
    const data = { channel };
    const { beforeReply, replyFits, successHeader } = ctx;
    if (!beforeReply || !successHeader || !replyFits?.(data, 16_384))
      throw new EpEnvelopeError("resource-exhausted", "The display label reply would exceed the broker limit.", undefined, "not-executed");
    const authorize = (outcome: Outcome) => authorizePurge(deps, ctx, caller, outcome);
    await authorize("not-executed");
    let failure: unknown;
    let outcome: Outcome = "executed";
    try {
      const state = await preflightDisplayLabelPurge(nc, deps.space, channel);
      if (state === "restored-empty") {
        outcome = "not-executed";
        successHeader(DISPLAY_LABEL_PURGE_RECEIPT, "restored-empty");
      } else {
        await authorize("not-executed");
        const store = await openDisplayLabelBucket(nc, deps.space, true).catch(() => { throw labelReadFailure(); });
        await clearDisplayLabels(store, deps.space, channel, false, displayLabelCaller(caller), () => authorize("not-executed"));
        successHeader(DISPLAY_LABEL_PURGE_RECEIPT, "cleared");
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
    return data;
  };
}
